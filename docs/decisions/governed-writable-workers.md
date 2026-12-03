# Decision — governed writable workers

The maintainer's [2026-10-11 statement and rulings](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6112643600)
on [#1636](https://github.com/schlessera/brain-kit/issues/1636) restore direct
writes for ordinary turns. Every turn stays inside the isolated worker. This
record settles how that works.

> It's important for me that the flexibility of the previous way of working with
> the brain stays as intact as possible. We want additional controls so that we
> might want to block more or monitor the cost for more things. But the general
> approach of being able to make modifications to the systems as you go is
> wanted. It should be governed and you should have policies that you can
> enforce, but it should not be completely locked down by default without any
> meaningful way of productively working like we did before.

**The product principle (maintainer, 2026-10-11).** The ordinary flow is: the
user asks, and it happens — usually on the first attempt, and as efficiently
as possible. The agent may hit a roadblock and try something else until it
gets a proper result. That is fine, but every roadblock is tracked, so it can
be removed over time. A roadblock is removed in one of two ways: better agent
guidance, or a capability change that makes the first attempt work.

Every control below is judged against that principle. A control that turns
ordinary requests into roadblocks costs more than the risk it removes.

**The governing rule (maintainer, 2026-10-11, verbatim):**

> This should generally work that way and should guide the design of the
> flows, the permissions, policies, and so on. The only thing we want to ensure
> is that this all happens within secure boundaries so that the agent cannot do
> something completely absurd that would break the system or leak data, and
> also that it doesn't go completely off the rails in terms of budget and scope.

The default is productive. The maintainer
[approved seven guardrail classes](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6112825672)
on 2026-10-11. A hard boundary or added friction exists only where one of them
applies. Everything else is allowed, observed and revertible, and is tracked as
a roadblock when it fails.

| Class | What it prevents | How this record enforces it |
| --- | --- | --- |
| **G1 — system integrity, including resource exhaustion** | Breaking the host, the server, the policy, git internals or the kernel interface. Starving the host of CPU, memory, disk or processes. | Worker namespaces and the read-only host, with `/proc/sys` covered read-only in #1629. [The host execution boundary](#the-host-execution-boundary): no host process runs repository code, git or the `brain` CLI against a governed brain. Tier A protected paths with self-bound ancestors. Durable quarantine of unexpected protected files. [Per-worker resource limits](#resource-limits-g1). |
| **G2 — data exfiltration** | Secrets or brain content leaving the host unseen, or reaching an inference provider the user did not allow | `.env*` is masked, not only read-only. The host home stays read-only under the profile masks; temporary tool writes use per-turn XDG directories. Claude uses an empty read-only runtime HOME (#2984). Egress is recorded, then allow-listed and byte-capped by the policy. Host Unix sockets are masked. Inference and paid providers go through server relays, so a `governed` worker holds no provider credential. [Data-to-provider routing](#data-to-provider-routing-g2). Where the host provides an identity helper, [the worker runs under its own uid](#worker-identity-g2), so the server's own state is denied by ownership. |
| **G3 — budget runaway** | Cost growing without a stop | Turn, session and day limits that **block**, not only warn. Refusal at admission, an abort mid-turn, and Claude's `maxBudgetUsd` as a backstop. CLI provider spend is counted through metered relays. |
| **G4 — scope runaway** | A turn that goes on and on: too many files changed, too much time, too many tool calls | Per-turn caps on all three. Reaching a cap **escalates to the user** rather than failing silently. |
| **G5 — outward actions as the user** | An effect outside the brain in the user's name: git push, GitHub posts, email or messages, bookings, payments | [Approval, or a policy allow-list](#outward-actions-g5). Everything inside the brain stays free. |
| **G6 — untrusted input and persistence** | Content from the web, email, shared documents or cloned repositories steering the turn | [Taint](#untrusted-input-g6) makes egress and outward-action rules tighter for the rest of the session, and flags the turn's writes to steering artifacts. |
| **G7 — self-modification of steering artifacts** | Skills, instructions, memory, hooks and scheduled tasks changing unnoticed | Changes are allowed, but [journaled as their own class](#steering-artifacts-g7) with easy review and revert. The policy itself stays unwritable to agents (R35). |

Two principles cut across the classes:

- **Reversibility determines friction.** A reversible, journaled edit is free.
  An irreversible effect needs approval: an outward action, an unjournaled
  delete, a history rewrite or a force-push. This keeps approvals rare.
- **Every change is attributed.** The journal, governance events and outward
  actions record the actor: the user, an interactive, voice or autonomous turn,
  a server route, or a change made outside any turn. They also record the turn
  id, the session, the model and the profile.

Every sub-issue of #1636 names the class it serves. Work that serves no class
may not add a block or a confirmation. It may add observation, revert or
roadblock tracking.

| Ruling | What it selects | What it replaces |
| --- | --- | --- |
| 1 | `governed` is the default for interactive and voice turns. The brain is writable in the worker, except policy-protected paths, which are mounted read-only. Each turn's changes are journaled and revertible. | The read-only brain for interactive and voice turns. That view becomes the opt-in `strict` profile. |
| 2 | Policy lives in the brain repository, mounted read-only in every worker. It is changed outside a turn or through an explicit approved action. | R33's v1 rule that the host reads no policy. R35 stays: no agent runtime writes policy. |
| 3 | Autonomous turns keep the restricted envelope. | Nothing. A later ruling may widen them. |
| 4 | Four monitors: a change journal, cost budgets, a tool and command audit, and egress recording and limits. | Interactive turns had no budget and no egress record. |
| 5 | A turn's limits are stated to the agent and in the UI before it starts, generated from the inputs that enforce them. | Limits discovered only through failures. |
| 6–7 | Three write areas, each with a lifecycle. A linked turn-temp file is promoted automatically. Every intervention leaves a machine-readable record and no user-facing noise. | The 7-day and 1 GiB scratch prune deleting linked files. |

Production showed what the read-only default broke. Scratch, workspaces,
renders and CLI writes failed ([#1626](https://github.com/schlessera/brain-kit/issues/1626)).
Runtime state overflowed its tmpfs ([#1621](https://github.com/schlessera/brain-kit/issues/1621),
[#1625](https://github.com/schlessera/brain-kit/issues/1625)). Docker hosts
needed options that nothing documented ([#1622](https://github.com/schlessera/brain-kit/issues/1622)).
Large documents could not be edited through the hosted route
([#1624](https://github.com/schlessera/brain-kit/issues/1624)).

## What this supersedes, and what still binds

Each passage in [the all-writer decision](policy-write-boundary.md) that this
record reverses carries a dated note pointing here. They are:

- **"Each worker receives a read-only authoritative brain view."** It now
  holds for `strict` and `restricted` workers only. A `governed` worker binds
  the brain read-write.
- **"Ordinary shell and custom-extension writes therefore no longer directly
  change authoritative brain files."** Reversed for `governed`. Shell,
  extension and CLI writes reach the brain directly, and the journal records
  them.
- **R33's no-policy-read rule.** The server now reads the governance policy
  file. The file grants nothing to autonomous turns, and R34's grant files are
  still deferred.
- **"CLI writes through a read-only worker fail visibly"** and **"Claude uses
  the structured server write/edit tools rather than translating native
  built-in callbacks."** Under `governed`, the CLI writes and Claude's native
  `Write`, `Edit` and `NotebookEdit` tools are available again. Under
  `strict`, both rules still hold.

Everything else in that record still binds:

- Every writer enters a worker before it initializes.
- The per-turn host probe refuses visibly, and there is no unsandboxed
  fallback.
- R35 holds: no agent runtime writes policy.
- R31 and the restricted envelope for autonomous turns are unchanged.
- The validated application route, its approvals and the PNG mask operation
  are unchanged.
- Writable overlays and copied scratch brains stay declined. The approved
  read-only startup execution view below is a separate exception.

The [voice decision](voice-permission.md) still binds: speech may refuse a tool
but never grant one.

## Live conversation policy supersession — 2026-10-28

The [#3070 ruling](https://github.com/schlessera/brain-kit/issues/3070#issuecomment-6457436905)
and [voice policy amendment](voice-permission.md#live-conversation-policy-supersession--2026-10-28)
supersede this record's separate voice policy origin/tool membership for
live-conversation host work. That work now selects `profiles.interactive` and
the ordinary session preference, including the same permitted governed writers,
screen confirmations, scope/egress checks, journal and supported revert as typed
work. Its message source remains `voice-conversation`. The historical voice
sections below still describe explicit legacy restricted-posture consumers;
they are not the live host's policy. Speech cannot grant. Protected paths,
pre-initialization isolation and every ordinary writer check still bind.

## Profiles

A profile is the worker's filesystem and network view. Tool membership is a
separate axis: it is the existing allowlist mechanism and does not change here.
What a turn can do is the intersection of the two.

| | `governed` (default for interactive and voice) | `strict` (opt-in) | `restricted` (autonomous, fixed) |
| --- | --- | --- | --- |
| Brain | Read-write bind, with protected paths read-only | Read-only (the 0.41 view) | Read-only, `.git` masked |
| Writable areas | The brain, plus #1626's named areas | #1626's named areas only (scratch, workspaces, turn temp and per-turn XDG directories; HOME stays read-only) | Turn temp only |
| Host root | Read-only, with runtime and home directories masked | Same as `governed` | An explicit read envelope |
| Network | Host namespace until the egress monitor lands, then a private namespace with the egress proxy | Same as `governed` | Loopback plus the inference relay |
| Claude native `Write`/`Edit`/`NotebookEdit` | Auto-allowed on typed turns; voice calls refuse | Registered but refused at call time. The server tools are used instead. | Not in the roster |
| Server application tools | Available | Available | Proposal route only |
| Journal | Yes | Yes. It only ever sees named-area and server-route changes. | No authoritative changes are possible |

**How a profile is selected:**

- **Interactive and voice.** The policy file's `profiles.interactive` and
  `profiles.voice` choose `governed` or `strict`. Without a valid policy, the
  default is `governed`.
- **One session.** A user may tighten one session to `strict` through an
  authenticated session setting. Nothing loosens a profile below the policy.
- **Autonomous.** The profile is always `restricted`, and the policy cannot
  change it.

**Delivered session tightening (#1663).** The existing model picker's This chat
section saves authenticated next-turn preferences in the operational session
catalog. An unbound composer saves only its preference under its existing
draft identity; validated first-send correlation binds it to the actual
named session. There is no draft text requirement or session reservation.
Admission still uses the same last-valid policy reader and may only tighten
interactive work. Voice shows its policy read-only; dictation is interactive.

> **2026-11-29 — the This chat section moved (#5097).** The profile group and
> its limits now live in the chat policy panel's This chat slot
> ([D59](design-kit/components-and-interactions.md#2026-11-29--d59-the-chat-policy-disc-and-panel-5092)),
> fed by the same composer hook and request; the model picker keeps model and
> effort.
The current worker never changes profile because a later save succeeded.
Unknown enforcement facts remain unknown, and requested preference is separate
from the actual admitted worker, including fallback
(`createSessionProfiles`, `packages/ui-server/src/ws/session-profiles.ts:35-234`;
`begin`, `packages/ui-server/src/brain/governed-turn.ts:239-750`).

**Where a turn falls back to `strict`.** The launcher refuses to start
`governed` when a protected path is a symlink, a hardlinked file
(`nlink > 1`), or another mount, using #1626's guard. In that case the turn
runs under `strict` and its capabilities note says why. Falling back to
`strict` gives a stronger boundary, not a weaker one, so "no weaker fallback"
still holds.

**Voice.** Ruling 1 makes voice `governed` too. Voice keeps its narrower
membership (`VOICE_ALLOWED_TOOLS`, `packages/ui-backend-claude/src/tool-policy.ts:120`):
no Bash, no raw `Write`/`Edit`, no archive, and approval returns false
(`const apply = createBrainApplication`, `packages/ui-server/src/ws/bridge-capabilities/application.ts:68-96`).
A voice turn therefore writes only through curated capture and update, now
with a journal behind it. The writable mount gives voice no tool it lacked.
Pi still refuses voice turns.

**2026-10-16 native-tool registration amendment (#2022, #2048 A).**
Hosted interactive Claude keeps native file-tool definitions registered across
`governed`, `strict` and voice turns to preserve provider prompt caching.
Governed typed `Write`/`Edit` (and configured `NotebookEdit`) retain their
SDK auto-allow, alongside existing server writers. Strict and voice natives
refuse in the mandatory PreToolUse hook and permission callback before any
handler, approval card or lock acquisition; settings and remembered grants
cannot override that refusal. Native stale-read checks, write locks, journals
and protected mounts still apply to governed typed execution. The autonomous
roster and authority do not change. This amends native availability language
above; #2048 owns the broader bridge-roster amendment.

## The policy file

**Location.** `context/policies/governance.md` in the brain. It is Markdown,
and its YAML frontmatter is the policy. The body is free prose for the reader,
and nothing enforces it. The file is versioned with the brain like any other
document.

**Parsing.** The server parses it with `parseFrontmatter` and validates it
with a zod schema at the start of every turn. The schema lives in core, so the
server and a read-only `brain policy check --json` command share it.

**Why that location:**

- `context/policies/` is already denied to the application route
  (`if (folded[0] === "context"`, `packages/ui-server/src/brain/application.ts:99`).
- R34 already placed policy there.
- Scheduled-task definitions set the precedent of host-parsed Markdown under
  `context/`.

The `governance` slug is reserved, so a future R34 grant file can never shadow
it. `context/policies` joins `DEFAULT_EXCLUDE.dirs`, as `context/scheduled-tasks`
did: the file is host input, not an index document.

```yaml
schema_version: 1
profiles:            # governed | strict
  interactive: governed
  voice: governed
protect:             # added to the built-in protected set
  - me/identity.md
release:             # may name only built-in tier B paths
  - .claude/settings.json
budgets:             # USD at list price and/or tokens; warn and block are separate
  turn:    { warn_usd: 2, block_usd: 10 }
  session: { warn_usd: 10 }
  day:     { warn_usd: 25, block_usd: 60, block_tokens: 40000000 }
scope:               # per turn; reaching one escalates to the user
  max_files_changed: 200
  max_minutes: 30
  max_tool_calls: 300
commands:            # anchored regexes matched against Bash input
  deny:    [{ pattern: "^git push (-f|--force)", reason: "No force pushes." }]
  confirm: [{ pattern: "^git push", reason: "Pushing leaves the host." }]
egress:
  mode: record       # record | allowlist
  allow: ["github.com", "*.githubusercontent.com"]
  deny: []
  max_bytes_per_turn: 500000000
outward:             # G5; see "Outward actions"
  allow: []
  hosts: [api.github.com, uploads.github.com]   # extends the built-in list
taint:               # G6; see "Untrusted input"
  egress: { allow: [] }
providers: []        # G2; see "Data-to-provider routing"
```

**Validation rules:**

- Unknown keys are refused.
- Patterns compile under the [confirmation-pattern rules](confirm-patterns.md):
  a nonempty list with no valid regex is an error.
- `release` can never name a tier A path.
- `profiles` cannot name `restricted`, and no key reaches autonomous turns.

**When the policy is invalid.** The server enforces the last valid policy it
loaded during the process's life. When there is none, it enforces the
built-in defaults. A notice names the validation error.

**Where it is recorded.** The policy's hash is recorded on every turn's journal
entry, so a reader can always tell which policy governed a turn.

**How it changes.** Ruling 2 allows two routes:

- **An edit outside a turn.** An editor, a terminal or a pulled commit.
- **An approved action.** An agent may call a server tool that proposes a
  complete new policy. The server shows the user the diff on an approval card,
  and only after approval does a server-owned route write the file. The route
  takes `BRAIN_LOCK_KEY` and re-validates the schema. The tool cannot be
  auto-allowed. It is absent from voice and autonomous membership, and a voice
  answer can only refuse it.

Neither route lets an agent runtime write the file, so R35 holds.

**No hash activation.** R36's hash-activation design is not adopted for this
file. Inside a turn the file cannot change: the mounts below prevent it, and
the measurements prove it. Outside a turn, ruling 2 makes an edit legitimate.
An activation click would add friction and no protection.

**Reader and admission identity (#1650).** The schema and data-only reader live
in the shared internal common helper, consumed by core and the server
(`GovernancePolicySchema`, `packages/common/src/governance-policy.ts:101-130`;
`parseGovernancePolicy`, `packages/common/src/governance-policy.ts:176-209`).
This preserves the server's optional core peer (#1744).
The hash identifies the complete UTF-8 file bytes, including prose and
line endings; the body still has no policy semantics. This preserves a simple
version identity without a second YAML canonicalization algorithm. The strict
input format, defaults and read-only command are in
[supported inputs](../supported-inputs.md#governance-policy) and the
[CLI contract](../integration-contract/cli.md#governance-policy-check-additive-1650).
Mixed command lists retain their valid entries and report skipped sources;
nonempty entirely invalid lists refuse under the existing confirmation ruling.

Admission captures and freezes one effective policy/hash after acquiring the
writer gate (`createGovernedTurns`, `packages/ui-server/src/brain/governed-turn.ts:131-587`),
records it for strict and governed turns in host operational state,
and passes its protection list to the existing launcher/manifest. The journal
consumes that captured identity rather than rereading the file. Invalid edits
retain the process's last valid file/hash, or defaults with a null hash before
any valid file; known absence selects defaults. True voice uses the voice profile,
dictation uses interactive, and autonomous authority remains separate. Existing
host strict overrides and stronger fallback remain effective. This reader does
not enforce the budget, scope, egress, outward, taint or provider fields.
Their parsed values are inputs for their owning guardrails.

**Command deny and confirm (#1661).** Admission also captures the command lists
and their original source positions, including invalid entries skipped before a
valid rule. Claude checks denies before its PreToolUse shortcuts and callback;
pi checks them at the host permission RPC and its in-process tool gate. Both
recheck approved edits before execution. Policy confirmations join the existing
case-insensitive operator patterns and use per-use command cards; a remembered
tool grant does not answer them. The capability note lists the captured active
patterns. The existing governance writer retains each refusal or confirmation
with its hash and rule provenance, independent of span-detail retention.

**Authoritative agent applications (#1743).** Worker mounts and the privileged
application route consume the same admitted protection. The application bridge
is constructed after admission and captures that turn's list. It does not
reparse the policy on each tool call. Every proposed/planned document output
and submitted PNG destination is checked under the existing write lock and
again before publication. Protection is read-only, so permitted reads remain
available. Scratch cleanup performed by a permitted mask retains protected
files, directory descendants and ancestors too. Refusals use the existing
`policy_denied` result with no partial mutation; membership, live principal
authority, exact browser submissions, voice exclusions and static alias checks
remain independent requirements.

**Every host writer a turn drives (maintainer, 2026-10-25, #2876 option 1).**
Conversation inbox staging (`inbox_add`) and an autonomous turn's exactly
approved application refuse every target in the turn's admitted protection
set, with the application route's refusal: `policy_denied`, "This target is
protected by the policy admitted for this turn; no change was applied." The
hosted bridge hands inbox staging the list it captured at admission; an
autonomous turn's application takes it from the policy the turn was admitted
under (`protectedPaths: protectedPaths(policy.policy)`,
`packages/ui-server/src/inbox/autonomous-turn.ts:315`), where it previously
had none, so an approved autonomous write to a protected path now refuses.
One check serves every host writer, the application route and image masks
included (`createProtectedTargetCheck`,
`packages/ui-server/src/brain/protected-target.ts:109-129`). A target refuses
when it, an ancestor or a descendant is protected, compared both as named and
where every link on the way leads, so a link into a protected folder and a
protected path that is itself a link both count. The application route and
image masks open every target without following links, so a link on a
target's own way keeps their `alias_denied` refusal; only inbox staging,
which follows links, refuses it as protected. The `.env*` names count by
prefix, both a name a target would create and an existing one that links
elsewhere. A link no writer could follow, through a file or by `..` after a
missing folder, protects only its own name. A mask's scratch prune retains
the same places, where links lead included. Inbox staging is judged at each directory and file it creates, before
it publishes, and before every compensation removes anything: its own
partial or published arrival, and an earlier arrival that the call
reconciles (`conversation: (input`,
`packages/ui-server/src/inbox/intake.ts:212-216`). A call refused before
staging leaves no receipt and no item. Links are read at each change, so a
link a governed worker swaps in between two changes stops the next one; one
swapped in between a check and its own system call is not covered, because
staging writes by path rather than through anchored descriptors. When a link
moves an arrival into a protected path after staging began, its compensation
leaves it there with its cleanup receipt rather than remove protected
content. Writers the server
runs for itself are outside this rule: the staging cleanup and prune, which
already refuse a linked staging root, and the scratch prune pass. A policy
proposal writes the policy file because the owner approved that exact change.

## The host execution boundary

The independent review of this record showed that read-only mounts cannot, on
their own, keep repository-controlled code off the host
([review findings](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6112823126)).
Each case below was reproduced on a disposable fixture:

- **The config's dependencies.** The host imports `brain.config.ts`
  (`export async function loadUserConfig`, `packages/core/src/lib/config.ts:660`).
  The config can import local helpers and local module entries, and those
  files are not on any fixed list.
- **Bun startup.** A newly created `bunfig.toml` preload runs before any
  application code, in every host-side Bun process started with the brain as
  its working directory. The same goes for a new `.env`.
- **Git includes and filters.** A protected `.git/config` that includes a
  writable file still lets that file define filters, and `git add` runs them.
- **Writable git metadata.** A worker that replaces `.git/refs/heads` with a
  symlink makes a later host commit create a file outside the brain.

So `governed` adds one rule, which binds before the profile can be the default:

> **No host process evaluates repository-supplied code, or runs git or the
> `brain` CLI against the brain, once a `governed` turn may have changed it.**
> That work runs in a maintenance worker.

**What a maintenance worker is.** It uses the same launcher. The brain is
writable, the host is read-only, and nothing has a credential except what that
one command needs. It covers:

- the application route's planning and indexing (`initContext`,
  `prepareIngest`, `indexAll`);
- every server-spawned `brain` command (`execBrain`), including scratch prune
  and hygiene;
- cron's `brain sync` and `brain index`;
- every git invocation.

Declared writer admission also applies to asynchronous host fallback before
the first governed turn. Both complete and streaming commands acquire their
existing shared/exclusive gate before selecting host or worker execution;
required missing admission refuses before process creation. A streaming host
command retains admission through process exit and both output EOFs, including
inherited descendant output. Credential exclusion follows writer admission.
Optional missing gates and trusted `gate: none` readers retain their existing
behavior. Before spawning, a concrete host holder records negative provenance
alongside its advisory folder roots. Such a holder has no physical folder pins,
even if every requested root is named. Protected governed admission refuses an
active unpinned host peer; the inverse ordering refuses a new host before spawn
beside an active peer that may depend on retained folders. Those checks and the
negative record use the same cross-process gate transaction. Known host peers
remain concurrent, as do native shared holders; an unknown legacy peer refuses
protected admission. No existing writer is killed or made exclusive. This
negative accounting does not qualify a native plan as mounted-writer attestation
or complete the all-writer proof for provider exclusions.

**No host fallback under a folder policy (#2284).** A gate row records a host
writer only for as long as its owning server process and the child's output
pipes live. Neither bounds what that child started. A host child whose owner
was SIGKILLed, or a `setsid` descendant with closed output after a normal
return, could still replace a restricted folder after a new governed worker
had pinned it
([reproduction](https://github.com/schlessera/brain-kit/issues/2284)). No
parent-death signal, process group or EOF supervisor proves that every
descendant of an unsandboxed host process has exited. The maintainer chose
option (c) on 2026-10-22, over a sticky unknown-state refusal and over a
PID-namespace boundary for legacy fallback: **while a provider folder policy
is active, the legacy host fallback is refused entirely.** The refusal happens
before any host process exists, as `HostFallbackRefusedError`, and names the
folders. The existing peer refusals above are checked first and keep their
plain errors. It covers complete and streaming commands, gated and ungated
(optional missing gate, `gate: none`, the synchronous reader). A gated command
is checked inside its writer-gate transaction, so the check is ordered against
governed admission, and the policy is reread there. An ungated command reads
every active writer's plan from the gate in one transaction. Only with no gate
at all is the policy file the sole evidence. A provider folder policy
means a literal recursive folder selector (`<root>/**`) in a provider rule,
in the current policy or in a plan an active writer retains after the policy
is removed. A policy file that cannot be read or parsed is treated as unknown
folder state and refuses too, as does an active writer with unknown or
unverifiable folder provenance. A valid policy without provider folders, or
no policy file, leaves host fallback running. The one change there is that
an ungated command beside an attached gate now also refuses beside a writer
with unknown provenance, as a gated one already did. Managed and governed
execution do not change. Host fallback still exists for never-governed hosts.

This ruling does not apply to folders that appear after a host writer
started. A host writer admitted with no folder policy, whose admission has
since ended while a descendant keeps running, is outside the gate. A later
folder policy cannot account for it, and restarting the server does not end
that descendant. Before relying on provider folder exclusions on such a
brain, make sure no process that host fallback started is still running.

**Operational state lives outside the brain.** The fourth
[maintainer ruling on #1649](https://github.com/schlessera/brain-kit/issues/1649#issuecomment-6125423103)
requires the operational database and other private server state outside the
brain for every hosted profile. Boot refuses as `OperationalStateInBrainError`
before opening state or executing brain code when the database or private state
resolves inside the brain, including through symlinks or a new path's existing
parents. Database, WAL/SHM, and private-state inode aliases through hardlinks or bind mounts
inside the brain refuse too, including new database paths beneath a mounted state
parent. Aliases wholly outside remain valid. Worker masks cover configured state
directories and resolved database/token/quarantine targets. The refusal gives migration steps: stop the server, move the complete
state directory outside the brain, point the configuration at it, and restart.
The same diagnostic is reflected in host boundary status and the boot error/log.
No strict private-state exclusions are introduced and no mask is weakened.
**Maintenance temporary storage (2026-10-12).** Each command receives a
256 MiB temporary allowance, reserved in full against a separate 256 MiB
cross-process maintenance budget before repository code runs. Trusted
configuration can raise either limit; the budget must cover one allowance.
Server and cron share admission through their existing canonical UI-state
identity and access authority, independently of launcher uid or private
temporary directory. Standalone SDK callers retain a private per-uid domain.
Crashed ownership is recovered only when its process identity is positively
dead; unknown foreign PID-namespace ownership remains held. These limits do
not consume or derive
from agent-state capacity.

All maintenance temporary paths share one sized tmpfs. Maintenance workers
and their separate host-owned Git transport require bubblewrap's paired
`--disable-userns` and `--assert-userns-disabled` flags; startup refuses hosts
that cannot enforce
this maintenance-only restriction. The outer worker isolation and agent
capabilities stay as previously decided. Credentialed Git transport remains
separate and never evaluates repository code. This exception to general
capability preservation was explicitly approved in
[the #1708 decision](https://github.com/schlessera/brain-kit/issues/1708#issuecomment-6128047037).

The journal and revert run no git and import no repository code at all (see
below). The server itself must not run with the brain as its working
directory. Boot refuses `governed` when it does.

A malicious config, preload, filter or symlinked ref therefore runs only in a
sandbox with a read-only host.

Hosted scratch-mask verification enters the existing maintenance serialization
before application-lock admission, acquires its own complete native checkpoint
asynchronously and runs a credential-free, read-only Git query. It releases
that input after the worker drains, without creating or publishing a writable
stage (`createScratchIgnoreQuery`,
`packages/ui-server/src/brain/scratch-mask-query.ts:12-79`). Exit 1 means the
directory is not ignored. Launch failure, another exit or timeout means the
rule could not be verified; the mask remains refused without forwarding worker
stderr or claiming that the ignore file needs repair (`assertScratchMaskAsync`,
`packages/ui-sdk/src/server/bridge-tools/mask.ts:282-307`).

**Credentials never reach a process that evaluates repository inputs.** A
read-only host does not stop sandboxed code from stealing a credential it was
handed: a config that imports a writable helper, or a git config that includes
a writable filter definition, would run beside the push key. Credentials stay
in host-owned transports instead:

- **Git transport.** It goes through a host-private bare mirror with a host-owned
  configuration and no hooks. An uncredentialed maintenance worker moves refs
  and objects between the brain and the mirror over the local file transport.
  A separate transport worker fetches and pushes between the mirror and the
  remote with the credential. It never reads the brain's configuration or
  working tree. Objects that cross the boundary are data.
- **Paid providers.** Calls go through metered relays (see "Cost and budgets"),
  so no worker holds a provider key.

Host Git tokens are stripped from maintenance and agent worker environments,
including provider-credentialed maintenance. Every strip site uses the same
credential names (`HOST_GIT_CREDENTIAL_ENV`,
`packages/ui-sdk/src/server/subprocess-env.ts:265-268`). The mirror transport
and host skills installer retain their dedicated credentials and generic fallback.

**Interim exposure.** Until the mirror and the relays land, a maintenance
worker that needs a credential receives it directly. Code the agent can write,
such as a helper the config imports, could then read it. That is the same
exposure as before 0.41, it is listed in the capabilities status, and closing
it is a p1 sub-issue of #1636.

**What #1673 closed.** On a host with managed native storage, a credentialed
maintenance worker no longer receives the keys the provider relay carries
(`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and keys the operator
lists for it), and the brain's `.env*` files are masked as they are for a
credential-free worker. Its `brain` CLI reaches those providers through its own
relay (`providerRelayFor`, `packages/ui-server/src/brain/host-boundary.ts:859-868`).
What remains is narrower and stated in the status: keys the relay does not
carry (the `jev` reranker's, a `brain sync` agent runner's login) and every
key on a host without managed native storage, where there is no relay. Since
#3792 a turn worker's `jev` reranker is relayed; a maintenance worker keeps
that key, because its sync judge and propagation review call TypeSafe
directly.

### Module jobs: durable state and other repositories — 2026-11-02 (#3380)

A module's scheduled job runs in a maintenance worker like every repository
job. That left a module two things it may need and cannot have: a durable
place for state outside the brain (the host, homes and `XDG_STATE_HOME` are
read-only or per-run), and a credential for a private repository other than
the brain (`HOST_GIT_CREDENTIAL_ENV` is stripped, and only `sync` reaches a
remote, through the mirror transport). The
[maintainer ruled on #3380](https://github.com/schlessera/brain-kit/issues/3380):

1. **Durable state lives in a named per-module area inside the brain**,
   `.brain-ui/modules/<module-name>/`, gitignored, part of the module
   contract and published through output staging on every run. Host
   directories stay read-only. A module command reaches it as
   `ctx.stateDir()`, resolved against the worker's data root, never the
   read-only view its working directory shows
   ([the contract](../integration-contract/package-api.md#module-state-area)).
   A write to a read-only host path fails with a message that names this
   boundary and the state area, not a bare `EROFS`.
2. **Another repository is fetched by the host**, for repositories on an
   allow-list declared in module configuration, the way the sync mirror
   fetches: a host-private mirror, a separate transport worker holding the
   host's credential, and the module job reading the mirror over the local
   file transport. The worker never holds `GITHUB_TOKEN` or any generic
   credential.

Forwarding a generic `GITHUB_TOKEN` into maintenance workers and restoring
host-directory writes remain out of scope.

A second ruling the same day settled how point 2 grants and finds a repository:

3. **The grant is an intersection.** The module's config block declares the
   repositories it wants (a core-owned `repositories` key), and the host
   refuses any that the operator's allow-list, `BRAIN_UI_MODULE_REPOSITORIES`
   in host configuration outside the brain, does not also name.
   `brain.config.ts` is protected by default, but a governance policy may
   release it to governed turns. Without the host list, a governed edit
   could have turned the host credential into a read of every private
   repository it reaches. With it, the brain can narrow the host's grant but
   never widen it.
4. **The runner maps a job to its module at run time.** Before each module
   job, the runner runs a credential-free `brain module list --json`, which
   reports each module's `repositories`, and matches the job by its
   `<module>-<entry>` name and its command. Names alone are ambiguous because
   both parts may contain `-`. The crontab layout stays as it is.

A refused or failed fetch refuses the job before it starts. The fetch reuses
the sync transport unchanged: the same fixed mirror configuration, the
credential sent only to `https://github.com`, and a transport worker that
never mounts the brain
([the contract](../integration-contract/package-api.md#module-repositories)).

**The GitHub API of a granted repository — 2026-11-20
([#4259](https://github.com/schlessera/brain-kit/issues/4259), maintainer ruling
option 1).** A module job that must read issues or write to them reaches the
GitHub API through a host relay, never a token in its worker. The relay's grant
is the read grant above: only the job's granted `github.com` repositories. A
dedicated host-only credential, `BRAIN_UI_MODULE_GITHUB_TOKEN`, has no fallback
to `GITHUB_TOKEN`, the sync token or `BRAIN_UI_GITHUB_TOOLS_TOKEN`. Reads are
REST `GET` and repository-rooted GraphQL queries. Writes are a fixed operation
set (`issue_comment`, `issue_state`), each enabled per repository by the
operator's `BRAIN_UI_MODULE_GITHUB_WRITES` in host configuration, so editing
`brain.config.ts` cannot widen it. The relay is a per-run Unix socket in a
private server-owned directory, bound read-only into that one worker: only
that run's worker can reach it, where a loopback port would answer any process
on the host. A token placed
in the job's worker and leaving API writes to the operator's own host jobs
were both rejected.

A GraphQL read is rooted at a granted repository, as the ruling states.
Below that root, the relay also refuses fields that select another repository,
owner or account by name (`repository`, `repositories`, `owner`, `forks`,
`parent`, `search`, `viewer`, `headRepository` and the like). That denylist
cannot close every traversal GitHub's schema offers: an author's other issues,
or a cross-referencing issue elsewhere, still answer with whatever the token
can read, as the REST timeline does. By the maintainer's 2026-11-20 ruling on #4259,
the token's own scope is the read boundary below the root. One
`BRAIN_UI_MODULE_GITHUB_TOKEN` serves every module job, so the operator limits it
to the union of the repositories module jobs are granted. REST-only reads and a
token per module were not taken. Every host-view worker, agent and
maintenance alike, also covers `/etc/environment`. A container writes the cron
runner's environment there for pam_env, host-only credentials included, and a
worker builds its environment explicitly and never reads that file.

The protected list below keeps the policy intact, keeps secrets out of workers,
and stops a turn from steering later turns' permissions or start-up code.

## Protected paths

Protected paths are what governance and later workers rely on. A write to one
of them would let a turn change its own rules, or run start-up code or grant
permissions in another turn.

| Tier | Paths | Can the policy release it? |
| --- | --- | --- |
| A — governance, secrets and start-up code | `context/policies/`, `.git/config`, `.git/config.worktree`, `.git/hooks/`, `.git/info/`, `.git/modules/`, `.env*`, `bunfig.toml` | No |
| B — runtime permission and configuration surfaces | `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json`, `brain.config.ts`, `brain.config.json`, `package.json`, `bun.lock`, `node_modules/` | Yes |
| Added by the policy | Anything listed under `protect` | Yes, by deleting the entry |

Ignored dependencies inside a checkout get no protection; the brain's root
`node_modules/` keeps its existing read-only bind and admission alias walk,
because later turns and maintenance execute that code. A module store must
not activate without bounded installation, provider-aware views, independent
worker lifetimes and recoverable storage. See the
[state-boundary ruling](worker-writable-areas.md#state-boundaries-and-root-dependencies--2026-11-20).

**Why the tier A paths are there:**

- `context/policies/` is the policy itself.
- Git hooks and config run in every later git invocation, including the user's
  own clones of the brain.
- `.env*` holds secrets.
- `bunfig.toml` preloads code into every later Bun process started in the brain.

**Why the tier B configuration files are protected by default.** The config and
its dependencies decide what the maintenance workers do. Since the host no
longer imports them, protecting them is a default, not a containment
requirement. A user who wants agents to edit configuration as they go may
release them.

**`.env*` is masked, not only read-only (G2).** A present `.env*` file is
replaced inside the worker by a read-only bind of `/dev/null`. The agent cannot
read the brain's API keys. A CLI provider that needs a key reaches it through a
metered relay (see "Cost and budgets"), never through the worker environment.

Before the mask ships, the G2 sub-issue establishes which in-worker paths read
`.env` and which providers they call. A provider without a relay yet is refused
in turn workers with a named roadblock, and the key is not handed to the
worker. Where core can degrade, as hybrid search falls back to keyword search,
it does. The relay sub-issue is p1, because each refused provider is a
roadblock.

**How #1666 built it.** The audit found one in-worker path to `.env`, Bun's
automatic load from the working directory, which the mask already closes; the
[hosting guide](../hosting/agent-workers.md#secrets-and-provider-keys-in-turn-workers-1666)
lists the keys each first-party command reads. The launcher withholds every
provider credential in the subprocess descriptor from a governed or strict
turn worker, except what its backend declares for its own inference and what
an operator admits (`const turnProfile`,
`packages/ui-sdk/src/server/worker-launcher.ts:733-743`). A relayed turn keeps no
key. An unrelayed one keeps only its runtime's own inference credential, under
the 2026-10-22 ruling that hosts without managed native storage keep today's
inference credentials; pi resolves its own credentials there, so it keeps all
of them. The worker receives the withheld names, never their values, in
`BRAIN_WITHHELD_KEYS`.

The named roadblock is a notice the CLI prints, ending in a fixed token, and
the server records it as a `provider_unavailable` governance event. The
recorder reads the token from the tool output it already relays, as the
roadblock classifier reads its causes, with no channel from the worker to the
host. A key the user never set is not withheld, so a keyless brain keeps its
ordinary behaviour. The token is text in tool output, so the event is a
diagnostic and grants nothing, and the recorder caps it at 20 per turn. The
metered relays (#1673) return the CLI's providers to turn workers and take the
keys out of maintenance workers.

**How #1673 built it.** A turn with a turn proxy gets a provider relay beside
it, which the launcher names in `BRAIN_PROVIDER_RELAY_SOCKET`. A built-in
provider whose key is withheld sends its native request there; the host adds
the key and forwards it as the turn's own egress (G5). A key goes only to its
built-in first-party origin, or to an exact origin the operator lists for that
key in `BRAIN_UI_CLI_PROVIDER_ORIGINS`, under the 2026-10-23 ruling on #1673;
the backends' origin rulings grant the CLI nothing by analogy
(`startProviderRelay`, `packages/ui-sdk/src/server/provider-relay.ts:461-467`).
The inference relay's placeholder is not a key: the launcher names a key that
holds it as withheld, so a relayed Claude API-key turn's `anthropic-haiku`
reaches the host's key instead of failing authentication. The `jev` reranker
is not relayed and keeps the named roadblock. Video was excluded from #1673's
first slice; #2738 relays its Files lifecycle, admitting only upload URLs the
host validated and the handles that turn's relay created.

**Provider requests and taint — 2026-11-02
([#3246](https://github.com/schlessera/brain-kit/issues/3246)).** As built,
the relayed request was the turn's ordinary egress with "the turn's deny/allow
and taint rules". That rule is superseded for taint only: a validated
provider-relay request neither taints the session nor is narrowed by its taint.
Every other rule of this section still applies. The full ruling is under
"Untrusted input (G6)".

**Why tier B is protected by default.** Allow rules in project settings would
skip the server's approval prompts. Releasing one is a policy choice the user
makes in the brain.

**Deliberately not protected:**

- **`brain.db`.** It is disposable, and the CLI needs it to capture and index.
  It lives in `.brain-index/` with its sidecars. While provider folders exist,
  writers retain that directory as a whole (see "The index directory" under
  G2), but its contents stay writable. SQLite coordinates writers across processes
  (`PRAGMA busy_timeout`, `packages/core/src/lib/db.ts:111`). The host never
  takes authority from it.
- **`CLAUDE.md`, `AGENTS.md`, `.claude/skills/`, `.agents/`.** Changing them as
  you go is exactly the flexibility ruling 1 restores. The journal records
  those changes and can revert them.
- **`.brain-ui/`.** Agents file staged shares from it. One subtree is
  mounted read-only in the governed profile without becoming a protected
  path: `.brain-ui/attachments/`, where the host keeps chat attachment
  originals (#3153). No policy names it, and the host keeps writing it during
  a turn without a quarantine.

### How the mounts enforce it

After `--bind brain brain`, the launcher builds the mounts from the resolved
list:

- each **existing** protected path is `--ro-bind`-mounted onto itself;
- each ancestor of a protected path below the brain root (`context/`, `.git/`,
  `.claude/`) is self-bound **read-write**, which turns it into a mount point;
- protected directories that are missing (`context/policies/`, `.git/hooks/`,
  `.git/info/`, `node_modules/`) are created empty by the server before launch.
  An empty directory changes no behaviour, and module resolution continues past
  an empty `node_modules`.

The protected list is one more input to #1626's named-mount list, not a second
mechanism.

**Measured on 2026-10-11** with bubblewrap 0.12.0 on Linux 7.2 x86_64, using a
disposable fixture brain ([probe scripts](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6112682063)).

| Attempt inside the worker | Plain read-only sub-mounts | With self-bound ancestors |
| --- | --- | --- |
| Write a protected file | `EROFS` | `EROFS` |
| Hardlink a protected file into a writable path | `EXDEV` | `EXDEV` |
| Rename or unlink a protected file, or rename another file over it | `EBUSY` | `EBUSY` |
| Rename `context/` to `context2/`, then recreate `context/policies/governance.md` | **Succeeds. The host reads the attacker's policy.** | `EBUSY` |
| Rename `.git/`, then create `.git/hooks/post-commit` | **Succeeds** | `EBUSY` |
| `rename(2)` of an ordinary file across a self-bound ancestor | n/a | `EXDEV`. `mv` falls back to copy and delete. |
| Create an absent protected file such as `brain.config.ts` | Succeeds | Succeeds |

The first two columns show why ancestors must be mount points. Read-only
sub-mounts alone are defeated by renaming a parent. The cost is the `EXDEV` on
direct renames between `context/` or `.claude/` and the rest of the brain.
Ordinary tools fall back to copy and delete, and git writes new files rather
than renaming across directories.

**Absent protected files** cannot be mounted without creating them on the host,
because bubblewrap creates the mount point. A placeholder `brain.config.ts`
would break the brain.

With the host execution boundary in place, an absent name that a turn creates
can run only inside later workers, never on the host. The remaining risk is a
later credentialed or interactive worker picking it up, so it is closed with
durable quarantine:

1. **The manifest is durable.** Before launch, the server writes the turn's
   protected-path manifest (path, existence, type, device, inode, hash) to
   `brain-ui.db`.
2. **Quarantine at turn end.** Any tier A or tier B file that did not exist at
   turn start is moved into the turn's journal quarantine and removed from the
   brain. A diagnostic record is written, and the user can restore the file
   from history.
3. **Recovery after a crash.** At boot, every turn that has a manifest but no
   end record is reconciled the same way, before any maintenance worker or new
   turn launches.
4. **Startup execution views, and equal-authority peers.** The maintainer's
   [peer-visibility ruling](https://github.com/schlessera/brain-kit/issues/1649#issuecomment-6120164424)
   allows governed peers to consume configuration another governed turn creates
   while they overlap. These are G7 steering changes, journaled and revertible
   by the journal work. This replaces active-peer masking. Every other
   consumer freezes both bytes and absence at its own launch, as below.
5. **Credentialed maintenance is exclusive.** A maintenance worker that holds a
   credential (in the interim, see above) holds the writer gate exclusively
   from validation through execution and reconciliation (see "Revert").

A user who creates such a file from a terminal while a turn is running sees it
quarantined. That is the accepted cost.

**Symlinks.** A symlink an agent creates toward a protected file resolves to
the read-only mount (`EROFS`). A symlink toward the host root resolves to the
read-only host. Server routes that serve brain files keep their existing
no-escape resolution. Server code must not follow a brain symlink out of the
brain.

**The probe changes.** `probeWorkerHost` gains a `governed` mode. It proves
that a protected sentinel is unchanged and that an unprotected sentinel *was*
written, in addition to today's checks.

## Immutable startup configuration and explicit outputs

> **2026-10-14 — Storage mechanism superseded.** The complete immutable view
> requirement below still binds. [Native checkpoints](native-brain-storage.md)
> replace per-launch user-space full copies; governed peers still share the live
> brain and outputs still use authoritative validation.

The maintainer's [complete-view ruling on #1649](https://github.com/schlessera/brain-kit/issues/1649#issuecomment-6120567225)
approves complete read-only startup views for strict, restricted, maintenance
and host configuration consumers. A single frozen `brain.config.ts` is not
enough: its helpers, arbitrary transitive imports and configured resources must
be frozen too. Governed peers retain the live brain. A running snapshot
consumer sees neither new bytes nor a newly created configuration name; a new
consumer takes the then-current bytes at its own launch.

The view copies raw file bytes and link text through descriptor-anchored opens,
without evaluating repository code or sharing writable inodes. It is mounted
read-only at the original brain path. Concurrent changes during copying refuse
launch. Special nodes refuse copying; restricted views keep only an empty `.git`
mount point, since that profile masks Git and its daemon sockets anyway.
External runtime paths stay read-only under the existing explicit envelope;
the worker cannot reach the live brain through an alternate source path.

| Configuration consumer | Inputs in the complete startup view |
| --- | --- |
| Core config and modules | `brain.config.ts/json`, every imported helper and module, dependency manifests, locks, package resolution trees and data used by config |
| Bun child startup | `bunfig.toml`, preloads and their transitive inputs; `.env*` remains masked in credential-free workers |
| Git maintenance | Local config, worktree config, includes, hooks and configured hook paths, filters, fsmonitor, attributes, ignore files and programs/dependencies |
| Claude strict | Project settings, `.mcp.json`, instructions, skills, hooks, plugins and configured resources; restricted startup retains its existing exclusions |
| Pi strict | Project settings, package/extension/skill/prompt/theme resources, context files, `SYSTEM.md`/`APPEND_SYSTEM.md` and reload inputs |
| Host data configuration readers | Immutable parser inputs captured at operation startup; no host config imports, Git or CLI evaluation |

**Explicit writable outputs.** The execution view receives no write mount.
Strict persistent areas are mounted at `/tmp/brain-worker-areas/scratch` and
`/tmp/brain-worker-areas/workspaces`, outside it, from private startup copies whose writes are validated and
published after the worker exits, with their canonical link paths stated in the note. Restricted staging and inference remain outside the
brain. Maintenance receives `/tmp/brain-maintenance-output`, a private output
workspace; `BRAIN_ROOT` names that workspace and core configuration/module
resolution still uses the immutable execution view. Index files, skills sync,
module settings and sync state are validated and published by the server after
the whole worker exits. Worker output cannot change tier A inputs or escape
through a link, and a stale authoritative base refuses publication. Strict-area publication holds the server native-write path locks through commit, rechecks the base after copying, and installs absent output names atomically without clobbering a concurrent creator. Directory
versus file replacements are refused during preflight, before any deletion.
Publication also refuses deletion of a tier A ancestor directory, including an
empty `context` or `.git` whose protected descendants are currently absent.
This host-side check applies before any changed output is installed; worker
namespace mount points alone do not constrain the host publisher.

> **2026-11-20 — An incoming policy change from a sync is reviewed by the owner
> ([#4256](https://github.com/schlessera/brain-kit/issues/4256), maintainer ruling option 1).**
> The policy file is versioned host input, so a pull is where a policy change
> arrives. The refusal above still holds: a hosted sync's worker output never
> publishes a tier A change. When the only refused paths are
> `context/policies/governance.md` and the `context/policies` directory a first
> policy creates with it, on a sync with a remote, the host compares the stage's
> bytes with the upstream commit's own policy blob. The host transport reads that
> blob after the integrity check and the fetch, before the sync's worker runs,
> with replace objects disabled. Only equal bytes are reviewable, so worker output
> is never a policy source. The host then publishes nothing and opens a host-owned
> review through the existing policy proposals, the only policy writer, as
> Settings › Apify does (`createOwnerPolicyReviews`,
> `packages/ui-server/src/brain/owner-policy-reviews.ts`). A newer sync's review
> replaces the owner's unanswered one. Only the owner whose UI sync opened it can
> answer, and only an approval writes, in a `user` journal window. The next sync
> then merges the identical change cleanly. A scheduled sync opens no review and
> names the waiting change. Any other tier A change, a merged policy that differs
> from upstream's, or a sync without a remote keeps the refusal, with next-step
> text. No agent runtime, worker or autonomous turn proposes or answers these
> reviews, and the rationale shown is fixed host text. A Settings control for
> `outward.github.repositories` was not taken: chat's `propose_policy_change`
> already edits it.

Within one server process, maintenance clients serialize preparation through
publication per canonical brain. Even readers produce SQLite projections or
Git attribute objects in their private outputs; concurrent copies of that
state cannot be published independently without stale-base conflicts. This
serialization does not replace the writer gate or peer revalidation. Deferred
turn refreshes drain before the server closes the writer-gate database; shutdown
admits no further refresh. Git preparation carries cancellation, and streaming
launch rechecks cancellation before starting the command.

Git's server-built adapter retains expanded startup config, immutable hooks
and an attributes tree while directing repository state to the output workspace.
No host Git evaluates the repository. Curated application writes retain their
existing authoritative server path and exact-base checks. Credentials and
writer-gate admission retain their interim rules. This is an execution-input
snapshot, not a second authoritative brain or a writable overlay.

### Bounded startup and output staging (maintainer, 2026-10-12)

The [output-staging ruling on #1649](https://github.com/schlessera/brain-kit/issues/1649#issuecomment-6123713987)
gives publication storage its own per-worker allowance: 256 MiB by default,
host-configurable and validated. Its aggregate budget defaults to allowance
multiplied by the concurrent-session cap, with an explicit override. Admission
extends the runtime-state/turn-temp ledger; refusal is `worker_state_busy` with
Retry. Writes over capacity fail with named `ENOSPC`, never by overflowing a
host-backed directory. The allowance bounds newly staged writable bytes, not
the complete immutable input tree. **2026-10-13 correction (#1778):** the shipped
0.42.0 implementation charged startup inputs and duplicate baselines too; that
stronger constraint was not in the linked maintainer ruling and refused
legitimate large brains before launch. Complete immutable inputs retain the
existing 4 GiB logical copy guard in separately owned private storage; only
new/copied-up output bytes and writable filesystem overhead occupy the
kernel-bounded output upper layer. An input-capacity refusal remains named
and leaves status available without host fallback.
The agent's limits list and the hosting guide state the enforcing value.
Secret links are resolved in worker-visible names while brain components are
inspected through the held startup copy. Relative links, absolute brain links
and link/parent traversal keep their masks after the startup bind. Secret
destinations are masked in every separately named maintenance output or strict
area copy too; a writable copy cannot expose the same bytes through an alias.

Zero-filled extents are copied as sparse holes, preserving every logical byte
without allocating a sparse artifact's logical length in the immutable input
snapshot. Copied-up outputs remain charged for their allocated bytes. The
output capacity bound applies to allocated writable storage; logical file bytes
still meet the existing copy and inventory bounds. Deleting a lower-only input
does not release upper-layer write capacity.

The implementation retains a trusted copy-on-write mount helper until
publication and starts the worker's bubblewrap inside that namespace using `nsenter`. Its
starting view is still read-only, its output view still separate, and its own
fresh namespaces/masks still apply. Fixed parser inputs such as `.gitignore`
are captured through anchored descriptor reads and parsed as data; they need
no execution tree because the parser imports or executes no repository code.

### A turn's own applications reach its reads (maintainer, 2026-10-25)

A strict worker runs on its startup view, so the host applications of its own
turn never reached it: after 20 applied writes its in-worker `brain_search`
answered "Brain database not found", and its reads returned turn-start bytes
([#2848](https://github.com/schlessera/brain-kit/issues/2848)). A masked
turn's private index never received them either
([#2846](https://github.com/schlessera/brain-kit/issues/2846)). The
[design options](https://github.com/schlessera/brain-kit/issues/2848#issuecomment-6391571144),
the [A5 spike](https://github.com/schlessera/brain-kit/issues/2848#issuecomment-6391873894)
and the two rulings on #2848
([mechanism](https://github.com/schlessera/brain-kit/issues/2848#issuecomment-6391629520),
[after the spike](https://github.com/schlessera/brain-kit/issues/2848#issuecomment-6391925230))
settle it as follows. The complete-view ruling of #1649 is unchanged:
configuration still loads from the frozen view at the brain path.

- **A data tree beside the view (A5).** Every turn that does not run on the
  live brain (strict, voice, autonomous restricted) gets a host-owned data
  tree, mounted read-only at the fixed path `/tmp/brain-worker-data`, with
  the turn's own search index read-only over its `.brain-index/`. The worker
  gets `BRAIN_ROOT` and `BRAIN_WORKER_DATA_ROOT` set to the tree and
  `BRAIN_WORKER_CONFIG_ROOT` set to the brain path, so `brain` commands in
  either shell, Claude's `mcp__brain__*` server and pi's brain tools read
  documents and the index there while `brain.config.ts`, modules and module
  settings load from the frozen view. Core maps a root that resolves to the
  configuration root back to the tree, so a `.mcp.json` that pins
  `BRAIN_ROOT` to the brain, and discovery from the brain cwd, land on the
  tree too. The module-jobs scoring criteria and `settings/jobs.json` are
  configuration and load through `configurationRoot`, never the tree.
- **The tree is a per-turn copy (the approved fallback).** The spike proposed
  writing through the worker's manager stage. Its gating native proof failed:
  with a separate worker identity the stage's merged directory belongs to
  the worker UID with mode `0700`, and the server's own write and listing
  through it return `EACCES` (`prove-worker-identity.ts`, 2026-10-25). The
  ruling's fallback applies to every turn: admission copies the view's
  documents into a server-owned directory, keeping modes, timestamps and
  links, and leaving out `.git`, `.brain-index`, `node_modules`, `.env*` and
  the files those `.env*` names link to, which the worker's masks cover only at
  the brain path. A file the server cannot read across UIDs (a worker's own
  `0600` file) is left out too.
  It costs O(brain), 0.11-0.31 s on the 2,000-note fixture, besides the
  approved index copy. Applications write only non-hidden `.md` outside
  `context/policies`, and the image-mask operation only its PNG and its
  scratch prune's removals, so every other byte in the tree equals the view.
- **The copy runs as a pool (#2891).** Admission plans the tree (directories
  and links) in one walk, then copies the files and the index seed sixteen at
  a time off the event loop, requesting a reflink, and closes each directory's
  mode and times last. Measured with the real admission code on a native
  Btrfs checkpoint into the server's temporary directory, warm, as UID 1000
  and as root (receipts on #2891, 2026-10-25): 2,000 notes of 16 KiB with a
  115 MiB index 100 ms → 51 ms, 10,000 notes with a 574 MiB index
  471 ms → 245 ms; a cold first copy 283 ms → 59 ms and 1,234 ms → 247 ms.
  Two cheaper constructions were measured and not adopted. A reflink
  placement on the managed volume takes 43 ms and 202 ms with one file after
  another, because Bun's copy reflinks there already, but the server owns no
  directory on that volume outside the live brain (the manager requires a
  root-owned store, and the live subvolume is what governed peers write and
  checkpoints qualify), so it needs a manager-provisioned location and a
  capacity ruling first. Hardlinks from a shared base are refused by the
  readers that require one link (`checkGovernancePolicy`, the embedding
  policy, storage-attachment facts) and cannot cross subvolumes. The tree
  still holds one copy per concurrent turn on the temporary directory.
- **On managed storage the tree shares the checkpoint's extents (#2911).**
  The maintainer's ruling of 2026-10-25 on
  [#2911](https://github.com/schlessera/brain-kit/issues/2911) supplies the
  manager-provisioned location the bullet above lacked. A view the native
  manager acquired gets its tree from that manager: an app-owned directory in
  the manager's private `trees/` area on the same volume, outside the live
  brain and every checkpoint, with the documents in `data/` and an unmasked
  turn's index in `index/`. Admission still plans and pools the copy, but
  requires a reflink (`COPYFILE_FICLONE_FORCE`): a file that cannot share the
  checkpoint's extents fails the turn instead of being copied in full. The
  worker still receives only its own tree, read-only at the fixed path; the
  manager's area is masked in every worker, so it cannot reach a peer's tree.
  The tree's committed effects are bounded (`TURN_TREE_EFFECT_BYTES`, 64 MiB):
  past it the tree stops recording and the turn's index reads refuse. At the
  turn's end the server asks the manager to remove the tree, which it does
  only once no process mounts it. A masked turn's private index stays on the
  server's temporary directory, as do trees for views no manager acquired.
  Ownership, capacity and recovery are in the
  [native storage decision](native-brain-storage.md#turn-data-trees-on-the-managed-volume-2911).
- **Committed bytes enter the tree inside the commit boundary.** Each
  application hands the tree its committed effects with the live base each
  one replaced, partial staged failures included; an archive writes the
  destination and removes the source. A peer's later change to the live file
  never reaches the tree, so the worker keeps reading this turn's bytes. A
  tree write that fails refuses every later index read of the turn, honestly.
- **The turn index.** An unmasked turn's index is seeded from the view's index
  files at admission (the approved ≤0.35 s copy), and the host settles its
  write-ahead log before any worker opens it: a reader on a read-only mount can
  neither recover a log the checkpoint caught mid-write nor recreate missing
  sidecars. The index may lag the view's documents by what the host's batch had
  not yet indexed when the checkpoint was taken; the batch's watermark names
  those paths, flushed or not, and the first index read updates them.
- **Updates at the barrier.** The turn's index readers (the classification of
  #2835) wait for the turn's own update instead of the live batch. A
  credential-free strict worker on the frozen view runs the application
  route's maintenance program with the tree as its data root and only the
  index writable, over exactly the queued paths. A failed update refuses the
  read and is retried by the next one. Capture planning and the host's HTTP
  routes keep the live barrier for unmasked turns, and every turn still
  settles the live batch at its end.
- **Read-only, in place.** The index stays read-only to the agent (ruling 3 of
  the first decision); readers on the mount retry `SQLITE_READONLY_RECOVERY`
  and `SQLITE_BUSY_RECOVERY` a bounded number of times, which `busy_timeout`
  does not. The spike measured 2.5 million read transactions during in-place
  updates with no invariant violation, and a long-lived `brain mcp` that found
  every new note on its first connection.
- **What stays stale (accepted residuals).** Claude's `Read`, `Grep` and
  `Glob`, and shell commands that name the original brain path, see the turn's
  startup bytes. A Claude `Read` of a path this turn applied is refused, in any
  spelling the worker's kernel would resolve to it (links in the view,
  `/proc/<pid>/root` aliases, relative paths), and names `mcp__brain__brain_read`,
  which reads the tree. No Claude file tool reads the tree itself: Claude Code
  loads instruction files near the files it reads, so an applied `CLAUDE.md` in
  the tree must stay data that only the brain tools read. pi's `read_file`,
  `grep` and `brain_read` resolve against the tree, and pi's shell runs in it;
  pi loads its context files at startup from the frozen path. The sandbox note
  names the data path.
- **Image masks reach the tree too (#2892).** The mask operation hands the
  tree its committed PNG, with the mask bytes it replaced as the base, and the
  scratch prune's removals, inside the same lock as the live write. A worker's
  next read of the mask in the tree returns the applied bytes, a pruned
  scratch file is gone from it, and a Claude `Read` of the mask at the brain
  path is refused like any applied path. In a masked turn the PNG enters only
  under the provenance rule below, compared byte for byte.

**Provider-restricted turns (#2846, B1).** A masked turn's tree leaves out
the masked folders, the operational-state folders `.brain` and `.brain-ui` and
the generated-text caches, and repeats the masks over it. The caches stay out
of every tree under a provider rule, a recipient allowed every folder
included; its index is the
turn's private one. An effect enters the tree only if its path is outside every
masked folder, neither its result nor its base declares a type the recipient
may not see (`providerDeniedTypes`), and its base equals the tree's own bytes
at that path, or for an archive destination at its source: the view's, or this
turn's earlier effect, never a peer's. Anything else is removed from the tree,
so the next update drops its row; bytes this turn could already see may
survive in free pages, which the invariant allows. The updater sees the brain
path through the same masks as the admission build. A governed masked turn
reads the live brain, so its tree is not mounted; it only feeds the updates of
its private index, from its own retained checkpoint (ruling 1 after the spike).
The reusable base is never written: a turn works on its own copy.

- **Capture planning moves into a masked worker.** A masked turn's `brain_add`
  plans on its own tree and private index, after the turn's barrier, in a
  credential-free worker like its updates' that opens the index read-only, so
  planning never sees a masked document. This closes the limitation recorded under G2 that planning
  classified against the real index.
- **No in-turn `brain index` (ruling 3 after the spike).** A masked turn's
  private index is read-only, so the agent's `brain index` and `brain` CLI
  captures fail on it; the host keeps it current instead.

## The three write areas

> **2026-10-18 — Reference-source/worktree amendment (#2390).** The
> [reference-worktree decision](reference-worktrees.md) adds application-managed,
> read-only shared reference source outside brain content, capture and sync,
> plus tool-requested isolated worktrees for edits or stable reads. It does not
> exclude ordinary workspaces from journaling or scope accounting: intentional
> managed worktree edits remain governed and journaled. Existing credential
> isolation and profile/network restrictions still bind acquisition and access.
> Only explicit worktree tool access/resumption or renewal resets inactivity;
> cleanup retains unfinished or unknown-state work for hygiene disposition.
> These are selected requirements, not implementation or runtime evidence.

> **2026-10-23 — Managed worktree journaling (#2430).** A managed worktree is
> journaled as its own root, from its own checkpoints, under scope
> `reference_worktree`, and counts toward the holding turn's scope caps
> ([managed-worktree decision](managed-worktrees.md#journal-and-scope)).
> Workspaces keep their existing journaling.

Ruling 6 adopts the maintainer's model. Each area has a lifecycle contract, and
the capabilities note states all three and says which one to link:

| Area | Where | Lifetime | Linkable | Indexed or journaled |
| --- | --- | --- | --- | --- |
| Turn temp | `$BRAIN_WORKER_SCRATCH`, per-turn XDG directories, `/tmp` | Deleted at turn end | Never | No |
| Persistent scratch | `.brain/scratch/`, which is gitignored and served by the file routes | Survives turns. Pruned by age and size, but never while a retained conversation links the file. | Yes | Not indexed. Listed in the journal by name and size only. |
| Canonical brain | Everything else that is not ignored | Versioned in git | Yes | Indexed and journaled with content |

`workspaces/` is a sibling of persistent scratch. It holds clones of external
repositories, and the journal covers each workspace through its own git
metadata (see below).

**Link check at turn end.** Before the turn is reported complete, the server
scans the final response for links into turn temp. Each linked file is promoted
into `.brain/scratch/turns/<turnId>/` and the link is rewritten. The response
gets **no visible marker**: the user does not need to care where a file
started (ruling 7).

**The copy is descriptor-safe.** The link target is controlled by the worker. A
fresh tmpfs inside bubblewrap exists only in the worker's mount namespace, so a
privileged copier that resolved the path on the host could follow a symlink to
host files.

Turn temp therefore becomes a host-created private directory on a separate
tmpfs device, never on the brain's device, bound into the worker. #1626 owns
that mount. To promote a file, the server:

- opens every component from its own directory descriptor with `O_NOFOLLOW`;
- requires a regular file with one link;
- enforces the byte bound while copying, not only before;
- writes through an anchored destination under `.brain/scratch/turns/`, in
  the same way as the application route's `openTarget`;
- does all of this before the turn-temp directory is removed.

**Diagnostic records.** Each promotion is recorded with the source path,
destination, bytes, turn id and both links. A promotion over the per-turn size
bound is refused, the link is left unchanged, and that is recorded the same
way.

**As built (#1655, bounded by #1703).** #1655 first bound a private `0700`
host directory, on the first tmpfs apart from the brain, at the worker's
`/tmp`. That directory had no size limit, so one worker could fill a tmpfs
every worker and the host shared. The maintainer's ruling on #1703 replaced
it: each worker's `/tmp` is now a private tmpfs of exactly its turn-temp
allowance, mounted by bubblewrap with `--size`. It holds
`$BRAIN_WORKER_SCRATCH` and the per-turn XDG directories, and the per-turn
`$HOME` overlay is gone, because bubblewrap keeps an overlay's upper
directory on the host, where no size-limited mount can hold it. Before the
worker's command starts, the server opens that tmpfs from outside through the
sandbox's `/proc/<pid>/root`. It waits until the path is a tmpfs of exactly
the allowance on another device than the server's own `/tmp`, and keeps the
descriptor
(`function* openPrivateTurnTempSteps`, `packages/ui-sdk/src/server/worker-launcher.ts:1226-1254`).
Every later read goes through that descriptor, after the worker's namespace
is gone as well, and never enters another mount, so runtime state below
`/tmp` is never read as turn temp. The allowance (256 MiB by default,
`BRAIN_UI_TURN_TEMP_BYTES`) is admitted in the same ledger as runtime state,
against its own budget, and a turn that cannot reserve it is refused as
`worker_state_busy` (docs/hosting/agent-workers.md). The `turn_temp` tool
reports usage and purges paths through the same descriptor
(`export function purgeTurnTemp`, `packages/ui-sdk/src/server/worker-turn-temp.ts:625-636`).
The restricted envelope gets the same sized `/tmp` and promotes nothing.
After the worker exits, the backend
rewrites the answer text the turn appended to its saved transcript, and only
that text. It looks at Markdown link and image destinations and reference
definitions outside code. A file is promoted once per turn however often it
is linked, up to 128 MiB per file, 256 MiB and 64 files per turn
(`export function createTurnTempPromoter`, `packages/ui-sdk/src/server/worker-turn-temp.ts:155-167`).
The copy goes to `.brain/scratch/turns/<turnId>/` under a name the reader's
file links accept, so the rewritten link is brain-relative and is pinned like
any other scratch link. Each result reaches the server as a `promotion` or
`promotion_refused` activity event, which it stores as the governance event of
the same name. `scratch_unavailable` is the refusal for a turn whose
`.brain/scratch/` was not usable. The stored answer is rewritten before the
turn's history boundary is read. A reader still watching the live stream
holds the text as it streamed, so the server also sends the turn's clients
a `message_links` frame for each promoted file, and the client rewrites the
same destinations with the function the backend used. The link changes in
place, without a reload or a marker (#1698).

Classified blocks follow the same destination edits in persisted history
(#1704). The host retains the turn's original text and destination map,
then saves blocks under the rewritten text's hash with rebased spans.
It does this when promotion arrives and when classification completes,
so either completion order replays the same blocks. The original hash
remains available to other identical, unpromoted parts in the session.
Live blocks still use streamed-text offsets; the client and server share
the span rebasing function and discard ambiguous overlaps as plain Markdown.

**Pinning.** A link into `.brain/scratch/` pins the target. Prune skips pinned
files (`export function pruneScratch`, `packages/core/src/lib/scratch.ts:645`).
A pin is released when every conversation that links the file is deleted or
falls out of retention. If the scratch area still exceeds its size limit
(`SCRATCH_MAX_BYTES`, `scratch.ts:62`) after unpinned files are pruned, the
overage is reported. Pinned files are never deleted. A writer that prunes
after writing into scratch also passes the paths it just produced, protected
for that one call (`pinnedPaths`), so retained pins over the cap cannot make it
delete the output it reports; the next ordinary prune treats that output like
any other unlinked file (#1691).

The server scans retained backend histories before pruning and records stored
assistant links at turn boundaries. Its session-keyed snapshot is
`.brain/scratch-pins/pins.json`, replaced atomically. Core reads this data without
opening the server database. The separate `.brain/scratch-pins-required` marker
keeps missing snapshot directories fail-safe. Missing, invalid or unfinished
managed snapshots suspend deletion for CLI maintenance and prune-on-write too.
A retained-session scan and direct history confirmation release pins for deleted/expired sessions;
failed or aborted scans never release pins. The server records remaining cap
overage as a `scratch_overage` governance event, with logging as the fallback
when the event store is unavailable.

**Expired links.** A link whose file is gone renders as "expired", not as a
404.

**Why automatic promotion.** The alternative was a visible flag on the link,
which keeps the agent honest without copying anything. It lost because the
agent can only see turn temp, and the user can only reach scratch. A flagged
link is still a broken link, and fixing it costs another turn. The bounded
copy and the diagnostic record keep promotion honest without showing anything
to the user.

## The change journal and reconciliation

> **2026-10-14 — Capture and temporary-storage scope superseded.**
> [Native checkpoints and delta history](native-brain-storage.md) replace the
> full baseline capture described below. Changed-only retained objects keep
> their 10 GiB object/metadata/reservation cap; temporary native checkpoints
> use the separately configured finite managed-volume bound. Observation,
> attribution, guarded revert and honest partial-history guarantees still bind.

**Delivered journal behavior (#1652).** The host records raw observations at
admission, tool completion, 15-second scope observations and turn completion
before quarantine/gate release. Since #2834 a proven read's tool completion
is not observed ([per-result observation schedule](#per-result-observation-schedule--2026-10-25-2834)). The journal and private content objects are
operational state beside `DB_PATH`, masked from workers; they do not make
`brain.db` authoritative. Descriptor walking, the pinned ignore matcher and
the stat cache were implemented by
[the historical `createJournalWalker`](https://github.com/schlessera/brain-kit/blob/79d54278f1b2f35e929f4c6f182089360ab7759f/packages/ui-server/src/brain/journal-snapshot.ts#L36-L40).

The approved aggregate cap is 10 GiB. Reservations include retained raw
objects, simultaneous temporary copies, journal-owned SQLite pages and bounded
WAL/GC headroom. Reader leases prevent collection during downloads. Completed
detail expires oldest-first when space is needed; compact summaries normally
remain through the 30-day retention window, and can expire when only summaries
remain and cannot fit. Active windows and referenced/shared objects are never
collected. An incomplete initial snapshot refuses the worker; missing mid-turn
observations stop it while retaining observed versions and partial work. No
automatic revert or claim of recovering writes between observations is made.

**Host changes wait out a hold (#2853).** A journal observation or a scope
pause stops host-applied changes for a while; neither revokes the turn's
principal. No application, image mask or policy publication commits while one
is active. A route that meets one waits for it outside the shared brain lock,
for at most 60 seconds from the first hold, then checks again, and its final
check still runs synchronously before the commit. Past that bound it refuses
with nothing written, as `application_failed` for an application or a mask,
since a long hold is not revocation. A principal that really lost authority
refuses `authority_revoked` at once, waiting or not (`export async function retryHeld`,
`packages/ui-server/src/brain/authority-hold.ts:125-138`).

**Conversation intake waits out a hold at every write (#2869, maintainer,
2026-10-25).** A turn's `inbox_add` stages its arrival, publishes it, commits
its receipt and compensates what it abandoned, and each of those writes is
coordinated with the same hold rather than checked once at entry. Each change
runs through one write gate: it waits for a hold outside any transaction or
lock, sharing one 60-second deadline across the whole intake, then makes its
final check and its change in the same tick, so a hold that begins after that
check cannot overlap it. Staging writes are synchronous under the gate for that
reason. The final check renews the turn, the principal, the origin thread and
the turn's provider masks over the staging directory, and the receipt
transaction still refuses a receipt that reconciliation took meanwhile.
Revocation, turn replacement and cancellation refuse at once; a hold past the
bound refuses; none of them leaves a queue claim. Compensation is the host's
own effect: it waits for a hold on brain writes whatever the turn's authority,
and when it cannot run within the bound or after cancellation it removes
nothing and leaves its `cleanup` receipt for reconciliation. A committed
receipt is never compensated (`function writeBoundary`,
`packages/ui-server/src/inbox/intake.ts:113-127`).

**A pause the policy observation raises is a no-publication outcome (#2870,
maintainer, 2026-10-25).** Policy publication runs inside its own journal
observation, and that observation can itself reach a scope cap. Waiting there
would hold the observation, and Continue is refused while one holds; throwing
out of it would end the observation as failed and stop the turn's workers.
The callback instead stages nothing and returns, so the observation completes
successfully and releases its hold. The publisher then reports the hold
outside it, the brain lock unwinds, and the same bounded wait runs, sharing
its one deadline with every earlier wait of the request. Continue starts a
fresh attempt that checks live authority, validation, ancestry and the base
hash again and runs a new observation; the one approval carries over only to
unchanged bytes on an unchanged base. Stop, cancellation, revocation, turn
replacement and the deadline publish nothing and record no policy-updated
event; a no-publication attempt records none either. Real observation and
storage failures keep their existing handling, and a publication that
committed before its report failed stays `unknown` and is never retried
(`const held`, `packages/ui-server/src/brain/policy-proposal.ts:258-437`).

Every retained turn has one initially collapsed receipt. Known no-change is
zero; legacy/unknown detail and unknown cost/limits remain explicitly unknown.
The live receipt's polite accessibility status follows authoritative cost and
completion-state updates for its own session and turn. Repeated equal text and
unrelated updates do not mutate the live region; expired or inactive-session
receipts clear it. Known subscription zero remains distinct from unknown cost.
The existing reader dialog shows bounded raw text diffs (combined 256 KiB or
5,000 lines), with authenticated raw downloads for retained larger/binary
versions. The journal's policy-write seam requires a live original observation
window and records an approved server write as user/policy; approval and
principal authority remain the caller's responsibility. The policy publisher
creates, writes, fsyncs and removes its operation-owned staging name entirely
inside that synchronous callback, between the two serialized observations
(`await options.observeUserPolicy`,
`packages/ui-server/src/brain/policy-proposal.ts:371-394`). First publication
also removes the temporary hardlink before the final observation. No filename
prefix is ignored; a similarly named real agent change is still retained.
Failed staging preserves the original policy, while failed recording after
publication retains partial/unknown receipts rather than claiming completion.
Steering classification
and effective budget/scope enforcement belong to their own programme work.

**Delivered user revert (#1653).** The existing reader has a single-file history
action. Whole-turn revert opens one review dialog listing eligible and excluded
paths; its first focus reads the heading. Waiting, conflict, partial and unknown
outcomes remain in the original turn disclosure. Escape closes the reader;
it neither executes nor cancels an operation. Lost responses read the original
principal/session/source/selection-bound receipt and never blindly repeat a POST.
The exclusive gate queues new turns but permits shared maintenance an existing
turn needs to finish. Under the gate and existing brain/Git locks, descriptor
restoration compares existence, type, mode and raw bytes; later changes conflict.
Verified leased CAS streams avoid uncharged temporary brain copies. Effects are
journaled as a user revert for Undo through the same comparison, and incremental
index refresh is queued after releasing the gate. A write failure is partial,
not an atomic all-path guarantee. Explicit history restoration can recover
retained observed quarantine versions; private quarantine paths remain private.
Ignored, incomplete, Git metadata and unsupported entries are named exclusions;
missing or changed parents conflict. No unobserved empty-directory metadata is
invented.

**2026-11-20 workspace amendment (#4295).** Default governed and strict
turns bind `workspaces/` read-only after the existing root, symlink and mount
checks, without the writable-alias walk. A per-session code-changes switch is
stored with operational session preferences and frozen before admission's
first await. It survives resume; a save affects only the next turn. Enabled
sessions retain the existing writable alias scan. **Amended by #4297:** covered
Git checkouts use one Git change receipt instead of per-file rows, under the
[receipt ruling](reference-worktrees.md#git-receipt-amendment-2026-11-20-4297)
and [HTTP definition](../integration-contract/http.md#checkout-change-receipts-4297).
Both endpoint trees and blobs are owned and pinned beside the journal, charged
to its quota and invisible to workers. A durable receipt precedes file-coverage
retirement; a crash leaves partial coverage, never clean history. Capture and
preview run only in credential-free maintenance workers with repository
configuration, hooks, filters and fsmonitor disabled. Owner-confirmed revert
requires a fresh matching endpoint and otherwise shows both states. Notes
retain their existing before-images. Legacy rows remain readable.

Default turns exclude workspace paths from capture, retained rows, ignore
policy and observed-byte charges. Shared observations apply that exclusion
per turn: an overlapping opted-in writer keeps workspace versions and their
byte charges; notes keep their existing before-images, durability and caps.
This narrows the older coverage statements below; retained old history stays
readable. The mode and refusal alternatives reach the worker only in the new
turn's tail when first applicable or changed, preserving earlier provider
history. An absent optional workspace keeps the governed writable brain,
without a workspace overlay or live mountpoint. Creation beneath that absent
name remains ordinary retained and charged content for the whole turn; the
next default admission seals it. Exclusion requires a qualified read-only
workspace mount. Metadata readers omit checkout inventories; bounded delta inode probes recover
ordinary hard-link aliases before workspace exclusion. Strict and private-index
data copies leave a qualified inspection workspace on its sealed source. Workspace sealing precedes protected child masks, and its
ancestor pins remain read-only, preserving quarantine and provider masks.
Host applications keep workspace protection until a writable mount qualifies,
even when the saved switch requests one. Inspect participants do not change a
writer's frozen ignores or participate in workspace conflict attribution.
Installing or building requires the switch or a managed worktree
([the install ruling](reference-worktrees.md)).


Workspace inspection keeps source-read and destination-write authority separate.
Strict data roots overlay only a qualified sealed source and reapply every secret
and provider mask; the copied data tree's exclusions cannot be restored through
that alias. Status qualifies literal provider folder pins without creating paths.
If type folder translation still requires checkpoint configuration, its optional
profile and configuration-view fields remain unknown with an explanatory fallback.
Each turn keeps its own ignore-based steering classification and journal scope,
including ordinary root scope for content created beneath an absent workspace.

**Snapshots.** At turn start and at turn end, the server snapshots the brain's
working tree itself. It runs no git and imports no repository code:

- **The walk is descriptor-anchored.** A worker can swap a directory for a
  symlink between an `lstat` and the next open, so pathname operations are not
  enough. Every directory is opened from its parent's descriptor with
  `O_DIRECTORY | O_NOFOLLOW`. Every file is opened with
  `O_NOFOLLOW | O_NONBLOCK`, so that a FIFO cannot block the host, as
  `readRegular` in the application route already does. Each descriptor is
  `fstat`-checked before it is read; only regular files are hashed. This is the
  `/proc/self/fd` technique the application route already uses. Raw ref reads
  follow the same rule.
- **What it covers.** It skips `.git/` and `workspaces/` (which are snapshotted
  separately). It also skips paths ignored by the `.gitignore` rules **as they
  stood at turn start**. A pure matcher reads them as data, with no git
  configuration or attributes involved. Every path in the turn-start manifest
  stays covered until the turn ends. Editing `.gitignore` during a turn can
  therefore never take a canonical file out of the journal or out of
  scope-cap counting. The edit applies from the next turn on, and it is
  highlighted in this turn's history.
- **The stat cache.** It is host-owned, keyed by device, inode, size, mtime
  and ctime in nanoseconds. A file whose key changed has its **raw bytes**
  hashed. Symlinks are recorded by their target text, and each entry records
  its mode.
- **The store.** Changed content is written to a host-private,
  content-addressed store beside `DB_PATH`. Every object a retained journal
  needs is held in that store. Nothing depends on the brain's `.git`, so
  deleting brain objects, git garbage collection or an agent editing index
  flags cannot erase or hide a journaled change.

The journal entry is the difference between the two manifests. Reading
`.git/HEAD`, the refs and `packed-refs` as raw text without following
symlinks adds `HEAD` and ref movement.

> **2026-10-14 — Historical measurement scope.** These walker timings do not
> qualify the released per-turn object-retention and on-disk accounting path.
> [#1790](https://github.com/schlessera/brain-kit/issues/1790) reproduced first
> and warm journal-admission health stalls; the following cost conclusion is
> superseded by the [native storage decision](native-brain-storage.md).

**Measured on 2026-10-11** on a tmpfs-backed workstation with Bun. The times are
a lower bound for disk-backed brains
([script](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6112823126)).

| Tree | Cold (first snapshot in a process) | Warm, no changes | Warm, 20 changed | Warm, mtime churn |
| --- | --- | --- | --- | --- |
| 5,000 files, 79 MB | 61 ms | 19 ms | 20 ms | 17 ms (100 files) |
| 20,000 files, 315 MB | 275 ms | 94 ms | 104 ms | 87 ms (400 files) |

That is cheap enough for two snapshots per turn, plus the intermediate
snapshots that the scope caps use.

**Why not git.** The first design used a private index copied from
`.git/index`, then `git add -A` and `write-tree`, with the brain's objects as
an alternate. It measured 18–68 ms. The review then showed four ways it fails:

- copied `skip-worktree` flags hide edits from the snapshot;
- filters and includes from writable files run, even with hooks and fsmonitor
  disabled;
- alternates make retained snapshots depend on brain objects that an agent can
  delete;
- clean and smudge normalization records bytes that differ from the working
  tree, so revert would compare and restore the wrong content.

The git-free walk avoids every one of them.

**Workspaces.** Each `workspaces/*` checkout is snapshotted by the same walk,
excluding its own `.git/`. Its `HEAD` and refs are read as raw text. No git
runs on the host in a workspace.

**What the journal does not snapshot:**

- **Ignored paths.** Scratch and staged shares are listed by name and size,
  not stored. The exact root index family and publication copies have no new
  journal rows or byte charge after the 2026-11-20 amendment (#4302).
- **Commits, pushes and other egress.** They are recorded but cannot be
  reverted.

A change to `.gitignore` is itself journaled and highlighted, because it can
hide later files from the snapshot.

**Concurrent turns.** Parallel sessions share one brain. A path that changed
while two writable turns overlapped is recorded in both journals, marked with
the overlapping turn ids. The journal states that the attribution is shared
rather than guessing.

The alternative was precise attribution: a snapshot around every mutating tool
call, under a brain-wide lock. That is what the lock design rejected
(`export function bashLockKey`, `packages/ui-sdk/src/server/lock-keys.ts:57`):
one session's long build would block every other session's tools.

**Revert.** The user reverts from the turn's history entry. Revert is a server
action: never an agent tool, never voice, never autonomous.

**Why the keyed locks are not enough.** Native writes take a per-path lock,
and arbitrary Bash writes take none, so `BRAIN_LOCK_KEY` cannot make
compare-and-restore atomic against a running turn.

**The writer gate.** Every writer of a journal target holds the brain's shared
**writer gate** from launch to exit:

- `governed` turns;
- `strict` turns, which can write workspaces and scratch;
- uncredentialed maintenance workers.

A credentialed maintenance worker holds it exclusively.

**No deadlock.** A turn never awaits a credentialed maintenance worker, because
the turn's own shared hold would block it forever. Maintenance that a running
turn waits for is credential-free; for example, the batched index update a
turn's curated applications queue, which its next index read or its end awaits
(#2835). The automatic plain `brain index` command is keyword-only
and uses that same credential-free shared path; `--json`, which only
shapes the output the host reads to judge the run (#5086), keeps it plain. Flagged index operations,
including embedding and on-commit passes, retain the credentialed exclusive
path. Git transport and other credentialed work remain queued until no shared
holder remains.

Revert takes the gate exclusively too:

- it waits for running turns to finish;
- new turns queue behind it;
- the UI shows "waiting for running turns".

Revert also takes `BRAIN_LOCK_KEY` and `GIT_LOCK_KEY` against server routes.
Then:

- For each path, the server restores the pre-turn state, but only if the path
  still holds the turn's post-turn state. The comparison covers existence,
  type, mode and raw bytes. It uses descriptor-anchored opens without
  following symlinks, as the application route does.
- A path that has changed since is skipped and named as a conflict, like
  `stale_base` today. Revert never overwrites later work.
- A user may revert a single path.
- The revert is itself journaled, so it can be undone.
- Afterwards the server reindexes incrementally.

**Index refresh.** After every governed turn, the server runs an incremental
`brain index` under `BRAIN_LOCK_KEY`, off the turn's response path. Indexing
evaluates the brain config, so under the host execution boundary it runs in a
maintenance worker.

**Locking.** Native write tools and Bash go through the existing lock
classification:

- In Claude, the parent-side mutating hook takes `GIT_LOCK_KEY` or
  `BRAIN_LOCK_KEY` (`export function lockKeyForTool`,
  `packages/ui-backend-claude/src/tool-policy.ts:246`). The parent process is
  shared across sessions, so the lock is too.
- Pi takes its lock inside the worker (`brain: createBrainAccess(init.dataTree ? WORKER_DATA_ROOT : init.backend.brainPath), lock: init.sharedLock ?`,
  `packages/ui-backend-pi/src/worker-entry.ts:139`). Under `governed`, pi's tool
  lock must instead be the server's keyed lock, acquired over the worker RPC.
  Otherwise two pi sessions can interleave `git add` and `git commit`.

**Application tools coexist with direct writes:**

- **Server tools stay.** `brain_add`, `brain_update` and `brain_archive` keep
  their curated semantics, approvals, exact-base checks and synchronous
  indexing. `write_file` and `edit_file` remain the way to write under
  `strict`.
- **Native tools return under `governed`.** In Claude the
  `Write`/`Edit`/`NotebookEdit` disallow is lifted
  (`disallowedTools`, `packages/ui-backend-claude/src/sdk-options.ts:405`). In
  pi, the direct tools and a `bash` whose working directory is the brain root
  return (`export function bashTool`, `packages/ui-backend-pi/src/file-tools.ts:152`).
- **Approvals do not change.** Confirmation patterns and destructive-operation
  approvals still run in the permission hooks. The journal adds the ability to
  undo; it removes no approval.

**Native stale writes.** Interactive sessions remember SHA-256 observations of
native file reads and writes. Before Claude `Write`, `Edit` or `NotebookEdit`,
and Pi `write_file` or `edit_file`, a different observed byte version refuses the
write with an ordinary native tool error. A path the session never read remains
writable. This is an optimistic check before writing, not a lock against an
external editor throughout a native tool's execution.

The parent observes the worker's resolved mount sources, including strict
startup copies and writable area aliases; it does not substitute newer
canonical bytes for a frozen view (`createWorkerFileObserver`,
`packages/ui-sdk/src/server/worker-file-observer.ts:25`). A failed or changing
read cannot establish a new version. Claude's native `file_unchanged` response
also preserves the previous observation: it supplied no new bytes
(`const finishNativeFile`,
`packages/ui-backend-claude/src/permission-hooks.ts:155`).

Claude keeps these observations in its backend-owned session map
(`fileVersionsBySession: new Map()`,
`packages/ui-backend-claude/src/turn-runner.ts:104`). Pi keeps them in its
backend-owned session runtime across fresh per-turn workers
(`const nativeFileVersions`,
`packages/ui-backend-pi/src/session-runtime.ts:27`); internal RPC reports
observation phases for the actual granted native operation, not a supplied hash
or authority. Both also retain observations in host-private records and restore them before
resumed native tools run. Claude keeps these records beside its transcript
archive; Pi keeps them under its host-owned session directory. Neither worker
receives them as writable state or serialized authority. The record is bound to
the canonical brain root and native session identity; filenames contain only a
SHA-256 identity. Atomic replacement, file and directory fsync, private modes,
regular-file validation and a 16 MiB per-session metadata bound protect the
record (`saveNativeObservations`,
`packages/ui-sdk/src/server/native-observation-storage.ts:116-142`).
Saves wait on the file system off the hosted server's event loop, land in call
order, and complete before the tool they guard proceeds (#2416).

Read and write admission first retain an unavailable observation. A crash after the
worker was shown or wrote bytes but before the completion callback therefore requires
a genuine reread; it cannot turn an observed path into a never-read path.
Successful stable reads and completed writes retain their versions at each
observation, rather than waiting for turn end. Corrupt, aliased or unreadable
records refuse resume before tools run; failed retention refuses subsequent
writes until storage recovers.

A retained session from before observation persistence, or one whose record
is missing, has incomplete read history. It requires a genuine read before a
native write to an unrecorded path. Rereading establishes that path's current
version. This conservative recovery cannot infer that an unrecorded path was
never read. Sessions with complete retained observations preserve the approved
never-read behavior across restarts. There is no reconstruction of authority
from worker transcripts, and no extension of the observed-shell guarantee.

### Per-result observation schedule — 2026-10-25 (#2834)

> **Maintainer ruling (2026-10-24), Option A.** Schedule per-result
> observations by proven write capability in the actual execution path. Only a
> call proven read-only there may skip its observation. Bash, write-capable and
> unknown or custom calls keep it; a tool name or risk label alone is not
> evidence. Terminal and periodic capture, background-write completeness and
> the scope-limit bound stay; no coalescing, overshoot relaxation or durability
> change.

**Where the next request waited.** The bridge never awaits an observation: it
starts one per result and carries on
(`void host.journal?.toolEnded`, `packages/ui-server/src/ws/bridge-capabilities/emission.ts:273`).
The wait is the observation's hold. `held` takes it synchronously, before it
queues the capture
(`function held<T>`, `packages/ui-server/src/brain/turn-journal.ts:1143-1230`),
and the scope monitor's hold freezes every active turn's productive workers
until the capture completes (`before() {`,
`packages/ui-server/src/brain/turn-scope.ts:193-201`). Pi's agent loop runs in
its worker, so a frozen worker cannot send its next provider request until the
resume. On the native fixture the gap between a result and the next request
tracked the hold, not the bridge call.

**The schedule.** Every tool result is still observed, unless the call is
proven read-only, no other call of an active turn is still running, and no
active turn has run a call whose effects may outlast it
(`toolEnded(turnId: string, toolUseId: string)`,
`packages/ui-server/src/brain/turn-journal.ts:2205-2219`). Admission, turn end,
the 15-second timer, scope-limit observations, approved policy writes and
removal coverage observe exactly as before.

**Proof comes from the execution path.** The backend reports where each call
ran through the server-only `StartTurnRequest.toolExecution`, and the host
classifies that evidence together with the call's name
(`export function toolObservation`,
`packages/ui-server/src/brain/tool-observation.ts:61-69`). A call without
evidence is unproven.

| Calls | Where they run | Evidence | Result |
| --- | --- | --- | --- |
| Host bridge reads: `brain_read_base`, `query_activity`, `inbox_list`, `inbox_get`, `show_block`, `ask_user*`, `get_current_location` | In the host's handler. They read the UI database, Activity, a Git object or the client, and none reads the index, so no index barrier runs before them | The host dispatched that call's `bridge` or `readBase` RPC; it took no lock and reported no file phase | Not observed |
| Host bridge writers: the application route (`brain_add`, `brain_update`, `brain_archive`, strict `write_file` and `edit_file`), `inbox_add`, `resolve_action`, `complete_share`, `request_image_mask`, `propose_policy_change`, reference tools | In the host's handler; their writes finish before the result | Same | Observed |
| Pi `read_file` (direct worker read) | The curated `readFileSync` in the worker | The governed `read_start` and `read_end` RPCs for that call, and no lock | Not observed |
| Pi `write_file`, `edit_file` (direct worker writers) | The curated write under its path lock | The lock RPC plus `write_check` and `write_end` | Observed |
| `bash`, `grep`, `brain_search`, `brain_context`, `brain_read`, `brain_list`, `brain_graph`, `brain_read_many`, extension and subagent tools, anything else | A subprocess, or brain-owned code: `brain.config.ts` evaluated in the worker by the first index query (`async function ensureContext`, `packages/ui-backend-pi/src/brain-access.ts:182`), which stays loaded. Index readers also run a host index barrier first, which can write `.brain-index/` | None | Observed, and every later result of the turn is observed too |
| Every Claude tool | Built-ins run in the worker next to project settings hooks and the brain's own MCP server, which can run brain-owned code on any tool event | None reported; no proof condition holds for a journaled Claude turn ([#2875](#claude-tool-execution-evidence--2026-11-15-2875)) | Observed, as before |

The pi backend reports evidence only from its own record of each call's RPCs.
A call that names two tools, takes the write lock as a read, or reports only
part of its read proves nothing (`export function provenToolExecution`,
`packages/ui-backend-pi/src/worker-session.ts:30-38`). It reports nothing at
all for a worker that loads extensions. Extension handlers run on every tool
event, bridge reads included, and can write at any time
(`const extensionFree`, `packages/ui-backend-pi/src/worker-session.ts:143`).
With extensions loaded every result is observed as before.

Whether a worker loaded any is read from the worker's own loader, not only
from its configuration (#2874). The curated default
(`export function discoversPiExtensions`,
`packages/ui-backend-pi/src/extension-inspection.ts:81-83`) loads none. A
worker with discovery on counts every extension, extension load error and
extension runner path its session holds (`export function loadedPiExtensions`,
`packages/ui-backend-pi/src/native-session-runtime.ts:156-163`) and sends
that count in its `ready` frame, before the prompt and before any
model-directed code runs. The host accepts a count of zero as extension-free
and any other count as unproven, whatever the configuration said; a worker
that sends no count keeps the configuration's answer
(`function createExecutionProof`,
`packages/ui-backend-pi/src/worker-session.ts:257-263`). An installed or
repo-local extension is counted, and the managed worker then refuses the turn
anyway (`function unqualifiedResources`,
`packages/ui-backend-pi/src/native-session-runtime.ts:167-169`).

The count cannot change during the turn. In pi 0.99.2 the loaded set changes
only in `AgentSession.reload()`, which reloads the settings and the resource
loader and builds a new extension runner. Its only callers are pi's
interactive `/reload` and an extension command's `ctx.reload()`, which pi's
modes bind through `bindExtensions`. A managed worker runs no pi mode and
binds nothing, and a `/` prompt reaches only commands that loaded extensions
registered. With none loaded nothing can reach `reload()`. A turn that writes `.pi/extensions/`, a
settings file or a package changes only what a later worker loads. A worker
whose set can change, which is any worker with an extension loaded, proves
nothing. The guard before each model request rechecks the set as a backstop
(`export function installPiToolSafety`,
`packages/ui-backend-pi/src/tool-safety.ts:27-42`).

The worker's reports are evidence only while it has run nothing but
curated code. Once it admits a call outside the provable set (`bash`, `grep`,
an index tool that loads `brain.config.ts`, an application tool), or starts a
call under a running call's identity, it reports nothing more until it exits.
Code it ran could otherwise report itself as a host read. The host also
classifies evidence against the name the call started with, so host evidence
for a call that started as another tool proves nothing either.

**Completeness.** A skipped result belongs to a call that changed nothing and
left nothing running, at a moment when nothing else in an active turn was
running or could still be writing. The turn's terminal observation captures the
whole brain root, whichever results were observed before it, so every path's
state at turn end is in the journal. Writers are observed after their own result, as
before. After an unproven call, every later result in that turn is observed,
so a background writer's versions between calls are retained at the same
points as before. A call still running keeps a proven read's result observed,
so that call's intermediate versions are retained too. What the schedule can
delay is a change by a writer outside every active turn's calls: another
session without a journal, host maintenance or an external editor. If it lands
while the active turns make only proven reads, the change is captured by the
next observation the schedule keeps: the 15-second observation or the turn's
end. Those two already bounded it, because a turn can go any length of time
without a tool result; a per-result observation captured it only by
coincidence. Such a writer's intermediate version, overwritten before the next
kept observation, is not retained, just as it was not when no tool result fell
between.

**Scope limits.** `files_changed` and `turn_bytes` are evaluated on each
observation's facts. `files_changed` counts only changed paths outside
`workspaces/`, by path containment rather than a string prefix, so
`workspaces-old/` still counts. A reference clone fetched or checked out there
touches hundreds of files without changing the brain, and that alone paused
interactive turns. `turn_bytes` still counts workspace writes for opted-in change turns;
default inspection turns have no workspace rows or byte charges. The
free-space floor remains filesystem-wide. The journal summary reports the
paths covered by that turn
(#3793). A proven read changes nothing, so it cannot cross a limit.
A writer's result is still observed, so its own crossing is detected there.
After an unproven call every result is observed, so a limit that a background
writer crosses between two calls is detected at the next result, as before.

**Measured.** The fixture model of `scripts/prove-native-host.ts
--observation-timing` makes 20 calls of each tool, one per request, on the
native fixture (pi, governed, UID 1000, 2,000 notes); the PR records the host
load. Targets: a proven read adds under 50 ms median over its tool time, a
writer under 150 ms, and journal begin plus finish stay under 300 ms median.
Measured on 2026-10-25 at host load 12–17, median added ms with its p95
(added = round trip minus tool time) and the share of calls whose worker was held:

| Calls | Before | After |
| --- | --- | --- |
| Proven reads (`read_file`, `brain_read_base`, `query_activity`, `inbox_list`, `read_file` after a writer) | 546–607, held 19–20 of 20 | 72–98, held 0 of 20 |
| Writers (`write_file`, `edit_file`) | 639–754, held 20 of 20 | 668–774, held 20 of 20 |
| Unproven (`brain_search`, `bash`, `read_file` after `bash`) | 556–665, held 19–20 of 20 | 571–704, held 18–20 of 20 |

A proven read no longer waits for an observation: its remaining cost is pi's
own response handling and the relay, about 20 ms after the result and the rest
before the call starts. At that load it does not reach the 50 ms target. A
writer's result is observed as before, so writers stay far above 150 ms, and
journal begin plus finish stay above 300 ms (Claude 1,124 ms, pi 3,508 ms).
The observation's native checkpoint and release dominate a writer's cost
(#2872), and pi's finish also retained a whole new index version after each
automatic refresh (#2873, since made metadata-only; see below). Neither can be
cut by scheduling without weakening capture, so these targets are reported as
unmet rather than relaxed.

### Claude tool execution evidence — 2026-11-15 (#2875)

**Conclusion: negative.** The Claude backend reports no
`StartTurnRequest.toolExecution` evidence, and every Claude tool result stays
observed. No condition the host can check proves that a journaled Claude call
ran no project hook and no brain-owned MCP code. This was checked against the
installed Claude Agent SDK 0.3.293 and its bundled CLI (build 2026-10-07).

**The proof conditions.** A Claude read could skip its observation only if
all of these held for the whole session, as the pi backend's extension-free
worker does:

1. No hook runs from any source the CLI loads: managed policy, project
   settings, plugins, or agent and skill definitions.
2. No MCP server runs except the host's in-process `brain-ui` server. That
   rules out the brain's own `brain mcp` server and any other `.mcp.json`,
   plugin or agent-frontmatter server.
3. Neither of the first two can change during the session, including
   through reloads and code a turn introduces.
4. The host verifies all three from the runtime it launched, not from a
   configured flag or from documentation.

**Why none of them holds.**

- **Only interactive turns are journaled, and they load project
  configuration.** Evidence is wired only into the session-run turn request
  for a governed turn with a journal (`export function turnRequest`,
  `packages/ui-server/src/ws/session-run/backend-entry.ts:219-234`). That turn
  is never a restricted autonomous one. It runs with `settingSources:
  ["project"]` and without `strictMcpConfig`
  (`const sdkOptions: Options`, `packages/ui-backend-claude/src/sdk-options.ts:406-422`).
  Only the restricted envelope reads no settings and uses no project MCP
  configuration (`function applyTurnSettings`,
  `packages/ui-backend-claude/src/sdk-options.ts:615-624`), and no journaled
  turn uses that envelope. Without `strictMcpConfig`, the SDK applies project
  `.mcp.json`, plugin and on-disk agent-frontmatter MCP servers (the installed
  `sdk.d.ts`, `strictMcpConfig`).
- **The default brain runs brain-owned code for the whole session.** The
  template's `.mcp.json` declares the `brain` server, `bun
  node_modules/.bin/brain mcp`. It starts with the CLI, before any call. It
  evaluates `brain.config.ts` and its modules, opens `brain.db`, registers
  module tools, and advances compute jobs it started for as long as it lives
  (`export async function startMcpServer`,
  `packages/core/src/mcp-server.ts:551-623`). That is the Claude counterpart of
  a pi worker with extensions loaded, which reports nothing.
- **The CLI reloads configuration during the session.** The bundled CLI has
  a settings change detector that watches the settings files for additions,
  changes and deletions, a skill change detector, a plugin-directory watch and
  a managed-settings poll. Each re-reads its source mid-session, subject only
  to a `ConfigChange` hook. The SDK lists `user_settings`, `project_settings`,
  `local_settings`, `policy_settings` and `skills` as sources that can change
  (the installed `sdk.d.ts`, `ConfigChangeHookInput`). Settings checked at
  launch therefore do not describe a later call.
- **The host cannot read the effective hook set.** Managed hooks run even
  under a non-managed `disableAllHooks` (the installed `sdk.d.ts`,
  `policyHookCount`). The SDK's `Query` exposes no method that returns the
  hooks in force. `get_hooks_listing` exists only as an internal control
  request subtype, and it would be a snapshot that a reload can make stale.
  `includeHookEvents` streams hook lifecycle messages, but the SDK documents
  it as an output option, not as a complete or ordered record. Hooks on
  events other than tool use, such as `ConfigChange`, `FileChanged` and
  `InstructionsLoaded`, also run outside any call.
- **Protection does not cover every input.** `.claude/settings.json`,
  `.claude/settings.local.json` and `.mcp.json` are tier B, which the policy
  may release (`export const PROTECTED_TIER_B`,
  `packages/common/src/protected-paths.ts:25-34`). `.claude/skills/`,
  `.claude/agents/` and the scripts a hook command runs are not protected.
  Code a turn writes there itself is covered: the call that writes it is
  unproven, so every later result of that turn is observed. A change by
  another writer outside every active turn's calls is not covered. That
  includes an external editor or host maintenance, and the CLI would pick the
  change up by reloading.

**What is guarded.** The backend never calls `toolExecution`. A scripted
Claude turn with a project `PostToolUse` hook and the brain's `.mcp.json`
server, and one with neither at turn start, runs `Read`, `Grep`, `Glob`, two
`mcp__brain-ui__` reads and `mcp__brain__brain_search` to their results. The
test fails if any of them reports evidence
(`packages/ui-backend-claude/tests/tool-execution-evidence.test.ts`). On the
host, evidence reported for a Claude tool name classifies as unproven, because
the classified names are the pi and bridge names
(`export function toolObservation`,
`packages/ui-server/src/brain/tool-observation.ts:61-69`). The schedule test
covers both points.

**Not measured.** No Claude read qualifies, so
`scripts/prove-native-host.ts --observation-timing` has no proven Claude read
to time. Claude's per-result observations are unchanged from #2834.

**What would reopen this.** The question can be reopened if a later runtime
gives the host a verified, session-stable hook and MCP server set: a public
query of the effective set together with a way to pin it against reloads, or
a launch mode that loads none. Even then, it would apply only to a brain whose
`.mcp.json` declares no `brain` server. Turning hooks off for interactive
turns, or dropping the brain MCP server from them, would change what a brain's
own configuration does, and that needs a maintainer ruling first.

### Index updates without version history — 2026-11-20 (#4302)

> **Maintainer ruling (2026-11-20).** The index database is a generated,
> disposable optimization. It needs no history. This amends #2873 and #2903
> for new observations; existing history keeps its presentation.

The exact root family and publication-copy matcher defined below now excludes
these paths from new change rows altogether. They contribute neither observed
bytes nor changed paths to the turn's scope. Another name beside the database,
a workspace's index and a separately held worktree's index remain ordinary
content. The worker's index protection is unchanged: omission from history
never authorizes a worker to modify what a later reader will execute or read.

The host records each application batch, separate credentialed refresh and governed post-turn refresh as an
`index_update` Activity event on each causing turn: generation, duration and
outcome (`complete`, `failed`, `index_capacity` or `cancelled`). Cancellation is recorded before shutdown suppresses its warning. A retry has a fresh generation. These
receipts use tool child spans with their causing session so a result preceding the backend root span is durable and reaches live subscribers. Revert and Undo refreshes carry their own journal turn IDs. Shutdown records a cancelled generation for queued refreshes that never start. Receipts stay in host storage. Existing index-version rows are served in their
previous metadata-only form, including the existing byte purge and restoration
exclusions; the upgrade does not erase their history.

**Observation-time bound (maintainer ruling on #4302, 2026-11-21).** Governed
workers keep their writable live index, including direct `brain index` and CLI
captures. Every shared observation measures the current logical size of the
exact root family and publication copies from sealed metadata. Its independent
cap is 4 GiB, matching the former default byte scope without charging generated
versions to retained turn bytes. Initialization sums metadata once; changes,
removals and renames update that total. No index content is read or hashed.

This live-index cap applies only when the actual turn sandbox can write the live root index. Strict and masked/private-index turns read their own sealed or read-only index and cannot be paused by an unrelated live index; their host index writers retain isolated quotas. The independent index cap comes from the host default, even under a custom content policy. Its governance scope event keeps the closed `cap: "turn_bytes"` value and adds optional `result: "index_capacity"` with `source: "default"`.

Past 4 GiB the existing scope pause applies, with optional receipt
`result: "index_capacity"` under the existing `turn_bytes` dimension. Scope
summaries add optional `indexBytes` (null when unconfirmed) and
`indexLimitBytes`. An interactive turn can receive the existing one-time finite
doubling for this independent resource only; that grant never raises the content
byte allowance. Independent content and index pauses both require an answer; granting one cannot resume past the other. The prompt names the ceiling Continue raises. A second hit, unknown measurement or absent worker has no
continuation grant. An unknown index size is explicit as optional `measurement: "unknown"` on receipts and scope events, with numeric compatibility placeholders zero for count/overshoot; these placeholders are not measurements. Current prompts, expanded Turn facts and voice outcomes say unknown, including overshoot. Only the newest open pause offers Continue; older open cards keep Stop available until the newer pause is answered, then expose their remaining accepted actions. A refused continuation never disables Stop. Voice stops by its existing scope rule. Old clients retain
their enum vocabulary and parse the optional fields without dropping records.
This is an observation-time guard, so an opaque command can overshoot between
observations, just as it could under the former byte scope. The separate disk
free-space floor and native storage admission still apply.

Host index maintenance has independent storage admission. Its maintenance temporary
allowance and aggregate budget both default to 256 MiB
(`BRAIN_UI_MAINTENANCE_TEMP_BYTES` and
`BRAIN_UI_MAINTENANCE_TEMP_BUDGET_BYTES`). Output staging has its separate
256 MiB per-worker allowance (`BRAIN_UI_OUTPUT_STAGING_BYTES`) and configured
aggregate budget (`BRAIN_UI_OUTPUT_STAGING_BUDGET_BYTES`). The native manager
continues charging retained extents until deletion is confirmed. Exhausting a
worker allowance returns `ENOSPC`; unavailable admission returns
`worker_state_busy`. The index receipt names either refusal, including SQLite `SQLITE_FULL`, `index_capacity`,
and queued application paths remain pending. Retrying after capacity returns
needs no operator judgment. Markdown and note before-images are unaffected.

### Observation commits and startup release — 2026-11-20 (#4294, #4304)

Directly readable changed versions are captured with at most 32 open version reads (16 paths, two sides each). Worker-private files defer fixed-reader fallback until those direct copies settle, then capture one side at a time. This stays within the native reader limit and charges only one temporary staging copy beside its retained object. Ready object reservations share one FULL ledger transaction;
Those reservations durably pin each expected version to its actual owners before publication: shared observations to their window, private memory and independent worktrees to their holding turn. Ready completions share another FULL transaction that converts the charge and removes copy reservations. A process crash before completion batching cannot make an already published before/after object collectible. Hash publication is serialized and link/unlink runs in
one event-loop turn, preventing transient multi-link reads. Under temporary
space pressure reservations shrink to one copy and wait for in-flight copies
before refusing or expiring history. Every file and its object directory remain synced before completion.
The observation rows commit before advancing the native checkpoint or resuming
workers. A failed batch joins all started readers before aborting its roots.
Startup releases dead native leases before journal recovery. The journal recovers actually published objects with their already committed reservation pins, marks an interrupted turn partial, and never reopens a released checkpoint or fabricates an unpublished version from live bytes. An uncommitted observation has no complete-history guarantee. An absent pending copy with only intent pins has never committed a retained version. Recovery and cancellation release its reservation, intent pins and pending object row together, without quarantine; the same hash can be retained again. A present ledger row or committed version metadata still proves earlier publication, so genuinely missing/corrupt published bytes remain quarantined. Unpublished bytes are never fabricated from the live brain. Recovery discards a dead copy's temporary hardlink before validating the digest, then releases the dead charge and reconciles its object in one admitted transaction, so a dead reservation that exceeds today's cap cannot block its own removal. Existing per-reservation recovery reconciles any interrupted batch;
a quarantined hash refuses only that version, preserving healthy batch peers. Inode caching shares successful retained hashes only: a directory permission failure at one name never suppresses a readable hardlink. Recovery removes a dead reservation's exact pending hardlink before checking its published digest, so a crash between link and unlink is recoverable. Scheduling ownership settles even if directory sync fails after publication; its durable storage charge remains until recovery.

Active-turn summary and scope counters advance from committed change rows.
Distinct paths, steering/kept/shared state, repeated hashed versions, ignored
maxima and disappearing legacy publication copies retain the prior SQL
semantics. Historical reads use the existing aggregation; restart rebuilds
active state from durable history rather than trusting a cached total.
Receipt-only operation writes preserve every cursor; operation changes reset
only the changed turns. An admitted `(turn_id,path,sequence)` index bounds
same-path history reads. New writes keep a first after-version per `(turn_id,path,peer_id)` and one first-conflict boundary per `(turn_id,path)` in admitted journal tables. Solo successors perform no version-history query. Shared writes use primary-key point lookups; they never copy a growing conflict list into change rows. History preserves every stored legacy conflict list, including its order and empty lists. A new writer stores its own first per-path baseline as the boundary between legacy and relation-backed rows. For new rows, it materializes the existing per-row `conflict` field from the single durable path relation when serving details, so released clients can keep reading `selected.conflict`. Durable storage remains linear; the existing repeated response size is preserved for compatibility. Operational backups preserve both relation tables and every row, compare their exact canonical definitions when present, accept older images without either table, and refuse a partial pair or altered schema. If the table admission cannot fit, historical reads and expiry remain available and only a new observation refuses until room returns. Table creation and every relation update use the existing FULL accounted writer; no unconditional startup migration allocates their pages. Admitted permanent capacity triggers (`JOURNAL_CONFLICT_GUARDS`, `packages/ui-server/src/db/journal-database.ts:129-134`) protect these tables on every open connection, including one opened before their admission. Backups preserve and validate a complete canonical trigger set, accept earlier images without the set, and refuse partial or altered sets. Capacity failure keeps the previous history readable, records the ordinary journal-capacity result on the uncertain observation, and retries admission automatically after ordinary expiry frees room.

A governed admission that needs no data tree hands its unused startup view to
a bounded background release owner. The durable native lease remains the same
through handoff and deletion, so startup recovery still finds an interrupted
release. Two active qualifying views (`STARTUP_QUALIFICATION_BACKLOG`, `packages/ui-server/src/brain/native-startup-releases.ts:6`) and two reserved/pending releases (`STARTUP_RELEASE_BACKLOG`, `packages/ui-server/src/brain/native-startup-releases.ts:4`) mean at most **four healthy ordinary admission/unused checkpoints** are pinned at once. Deliberately retained strict/data-tree/private-index consumers keep their existing independently admitted lifetimes; they are not unused cleanup backlog. Qualification admission waits before acquiring a writer gate or creating its checkpoint. Every created startup checkpoint has exactly one owner: its qualifying admission, its retaining consumer, or the retried release owner. Failed admissions retain ownership through their own cleanup attempt; a failed deletion transfers immediately to the retry owner.

Only the final governed branch with no data tree selects an admission release slot, after boundary, profile, provider masks and peer folder plans resolve. Empty provider path sets mask nothing; strict fallback and data-tree consumers take no admission release slot. If release capacity is full, the qualifying admission keeps its bounded view but releases its writer gate before waiting. It reacquires the gate, rechecks the current policy and compares the returned folder plan with the sandbox's plan. If a peer added a folder, admission refuses for a fresh retry before policy recording or worker launch. The checkpoint-refresh path makes the same comparison. No qualification-slot or release-slot wait holds a writer gate or shared hold. Strict and private-index consumers delete their own views at `end()`, as do failed admissions and replaced refresh views. These excluded cleanups never reserve or wait for an ordinary release slot. Only a failed deletion transfers, synchronously and without blocking `end()`, to the retried owner. That owner's excluded retry attempts have their own two-attempt execution bound and do not wait behind ordinary release slots. Failed excluded views remain charged by their existing native leases until deletion confirms; they are outside the four healthy ordinary-view bound. Admission observes cancellation without abandoning a created view. Observations request capacity first and
join a release in `observe_reserve` only after a positive native capacity refusal;
room already available never waits for deletion. Native deletion persists its `deleting` intent under the request lock, then deletes and syncs outside it. The intent fences reuse, duplicate releases join one owner, and final confirmation reacquires the lock. Unrelated checkpoint admission can proceed during reclamation.
Failed deletion keeps the lease and physical charge, retries automatically,
and records `startup_checkpoint_release` in Activity and the last failure in
`journal.cleanup.lastFailure` with timestamp, error class and retrying state. That cleanup failure alone never fails an
already running turn. `startup_view_cleanup` measures only handoff; each release
attempt records its own duration and outcome. Strict and data-tree consumers
keep their existing checkpoint lifetime.

### Metadata-only index history — 2026-10-25 (#2873)

> **Maintainer ruling (2026-10-25), Option B.** Record metadata only for the
> disposable `.brain-index/` family, including its database, WAL/sidecars and
> refresh publication artifacts under that directory. Keep path, size and
> change stamp/available identity facts so history shows that the index
> changed; do not retain, hash into retained objects, expose historical content
> for, or restore its bytes. History must identify these entries as
> metadata-only and non-restorable, not as complete retained versions or a
> failed capture. Rebuild the index from authoritative Markdown through the
> existing index workflow.

**Why.** Every governed turn queues an automatic index refresh after it
(`host.governedTurns?.refresh(host.workerLock)`,
`packages/ui-server/src/ws/session-run/teardown.ts:74`). The refresh usually finishes
while the next turn runs, so that turn's finish observation found a rewritten
`brain.db` and copied a whole new version of it into retained objects, inside
the observation's worker hold. #2831 measured 36 versions of a ~120 MB index in
one strict turn. The index is disposable: `brain index --force` regenerates it
from Markdown, and restoring an old copy over a newer one only makes it stale.

**The family.** Exactly `.brain-index/brain.db`, its `-wal`, `-shm` and
`-journal` sidecars, the embeddings lock database
`.brain-index/brain.db.embedding-lock.db` and its sidecars (added by #2903,
below), and a `.brain-index/.maintenance-<uuid>` publication copy,
by journal-relative path in the brain root's own capture, named from the shared
index location constants (`export function journalMetadataOnlyPath`,
`packages/ui-server/src/brain/native-journal-policy.ts:39-40`). Another name
inside `.brain-index/`, another root's `.brain-index/` (a workspace or a
managed worktree) and a similarly named file elsewhere stay ordinary content
with retained bytes.

**What the journal records.** Observation and before-version capture classify
these versions as metadata-only and never open them for retention
(`const retained = (entry`,
`packages/ui-server/src/brain/native-journal-capture.ts:88-89`). A version keeps
kind, mode, size and its ignored flag, carries `metadataOnly: true` and records
its opaque change stamp, with no content hash and no symlink target. Two
versions of equal size are told apart by that stamp, as ignored ones are
(`const identity`, `packages/ui-server/src/brain/turn-journal.ts:180-183`),
so every observed refresh remains a recorded change. A metadata-only version is an intentional
observation state: it adds no `missing` entry and does not make the turn
partial. Removal coverage never treats the family as eligible, and history
offers no shared-window conflict between versions it does not keep.
Scope accounting keeps its rules: the family already counted its largest size
once per path (#2831); the one difference is that a publication copy that
stays now counts its largest size once too, rather than each version.

**History.** History presents every index-family version as metadata-only
however it was recorded, so a version an earlier release retained is no
longer read
(`const presented`, `packages/ui-server/src/brain/turn-journal.ts:167-178`).
The reader groups these entries as the search index, recorded by size and
timestamps only, with no review action. Preview reports `metadata_only` and
download has nothing to serve. History revert and Undo read that same
presentation and exclude the family as `metadata_only`, so a version retained
by an earlier release is not restored either
(`reason = "metadata_only"`, `packages/ui-server/src/brain/turn-revert.ts:110`).
The operation's ordinary index refresh rebuilds it, so that exclusion alone
does not make the operation partial
(`const partial`, `packages/ui-server/src/brain/turn-revert.ts:473-478`). The bytes
earlier releases retained for these versions are purged at the journal's next
open (#2903, below).

**Measured.** `scripts/prove-native-host.ts --backend=pi --app-uid=1000
--observation-timing` on the native fixture (pi, governed, UID 1000, 2,000
notes) times journal finish for 10 one-write turns in one conversation, each
after the previous turn's automatic index refresh. On 2026-10-25:

| | Host load (1-min, start → end) | Finish median | Finish p95 | Begin median |
| --- | --- | --- | --- | --- |
| Before (retained index versions) | 7.8 → 14.0 | 2,531 ms | 3,019 ms | 514 ms |
| After (metadata-only index) | 10.0 → 12.7 | 518 ms | 563 ms | 486 ms |

Finish now costs about what begin does: the remaining time is the
observation's native checkpoint and release (#2872), not index bytes. Per-call
added time is unchanged within noise. Both runs then stopped on the same
unrelated index publication refusal of a changed sidecar stamp (#2878), after
the measurement was written.

### Purging earlier index versions, and the embeddings lock — 2026-10-25 (#2903)

> **Maintainer confirmation of #2890 (2026-10-25), two choices overridden.**
> Index versions retained before #2890 are **purged now** rather than left to
> normal retention expiry, and `brain.db.embedding-lock.db*` **joins the
> metadata-only index family**. The other implementation choices stand: a
> revert that skips only index-family entries reports `complete`, and
> metadata-only entries carry the opaque change `stamp`.

**Why.** A full index copy is about 120 MB per version, and history already
presented those versions as metadata-only, so their bytes could never be read
or restored again: keeping them for up to 30 days only held capacity. The
embeddings lock database is a cross-process lock `brain index --embeddings`
keeps beside the index; it carries no authoritative content either.

**The embeddings lock.** `EMBEDDING_LOCK_FAMILY` in
`@schlessera/brain-common/internal/index-location` names the lock database and
the sidecars SQLite may create beside it, and the journal's family is
`INDEX_FAMILY` plus that list under `.brain-index/`
(`export const INDEX_FAMILY_PATHS`,
`packages/ui-server/src/brain/native-journal-policy.ts:14-17`). Observation,
before-version capture, removal coverage, history, preview, download and
revert therefore treat it exactly as the index. A similarly named file,
`.brain-index/brain.db.embedding-lock.db.bak` or `notes/brain.db.embedding-lock.db`,
keeps its bytes.

**The purge.** It runs once, on the journal's write worker, when the journal
opens, after interrupted turns have been ended
(`while (await ledger.call`, `packages/ui-server/src/brain/turn-journal.ts:520`),
in at most two accounted commits whose progress is recorded in
`turn_journal_allocation.index_purge`
(`purgeIndexVersions(): IndexPurgeResult`,
`packages/ui-server/src/brain/journal-store.ts:315-367`):

1. Every recorded index-family version, in history and in revert records, is
   rewritten to the metadata-only form a new one has: kind, mode, size and the
   ignored flag stay, `metadataOnly: true` is added, and the hash and any
   symlink target go. That is exactly what history already presented, so no
   reader sees a change. Legacy rows carry no stamp, and none is invented.
   The same commit then drops, for each ended turn, its pin on an object its
   own index version named. A hash that any other record still names keeps
   every pin: a version of any path in any turn's history or revert record,
   an external memory note, or an attachment removal's retained original,
   which Undo restores through the removal turn's pin. Its object is
   authoritative content too. A turn that has not ended keeps its pins,
   because its process may still be recording, and a pin a turn holds
   without such an index version is never dropped.
2. Objects left without a pin or a reservation are then collected, as any
   ordinary collection does, and their bytes leave the journal's accounting.
   When the first step dropped no pin, it completes the purge itself.

A crash inside either commit rolls it back whole; a crash between them leaves
rows that name no object and objects nothing pins, and the next open runs the
second step. A collection that removed a file before its commit was lost
leaves only an unreferenced row, which the resumed step removes. A capacity or
storage refusal leaves the purge to the next open; meanwhile history presents
the versions as metadata-only, as before. Like the rest of startup recovery,
the purge cannot commit in a journal that is already over its cap. Turn scope summaries of ended turns
are history and stay as recorded.

**Bounded at open.** Pins are keyed by turn first, and two costs of a
collection searched them per object: asking whether any pin names an
object, and the pins' foreign-key check when an object row is removed. On a
journal of 2,000 turns, 120,000 changes and 4,000 objects that made the purge
take about 27 s. Collection now reads the pinned hashes once, and the purge's
collection commit runs without foreign-key enforcement, since it removes only
objects it found unpinned under the same write lock; that open takes under a
second (0.8–0.9 s measured). An index of pins by object would also have done
it, but its pages are added to the journal's file before any admission and
could push a journal near its cap over it, where even ordinary expiry can no
longer commit. The per-object foreign-key check still costs the collection
after every turn on a large journal (#2913).

**2026-10-26 implementation context:** the paragraph above describes collection
before the admitted index below. The purge-only enforcement exception remains
scoped to its second commit; ordinary collection keeps enforcement enabled.

### The index's wal-index at native publication — 2026-11-15 (#2878)

Native publication compares each changed output's live entry with the one
its worker started from and refuses a difference (`stale maintenance
output`). For `.brain-index/brain.db-shm` that comparison was wrong. The
file is SQLite's wal-index: shared memory, not data. A read-only
`brain_search` connection on the live index writes its read mark into the
file, or creates it when it is missing. So the live bytes differed from the
checkpoint's while nothing indexed had changed, and the whole refresh was
refused. Search then served the old index until a later refresh happened to
succeed.

**The ruling.** The wal-index follows its database. It is never hashed,
compared or copied. Whenever `brain.db` or `brain.db-wal` publishes, a fresh
empty file replaces it, or it is removed when the refresh removed its own. A
fresh inode is required, not just allowed: a reader that is still open keeps
its wal-index mapped. A new connection that paired the published WAL with
that file would follow frames that file still describes, and fail with
`SQLITE_IOERR_SHORT_READ`. The first connection to open an inode nobody
holds discards its contents and rebuilds it from the WAL, so the empty file
loses nothing. Publication still refuses a wal-index that is a link or a
directory. Every write to the index changes the database or its WAL, and
those two keep the full stale-input refusal, so a concurrent writer is still
refused (`const WAL_INDEX`,
`packages/ui-sdk/src/server/worker-native-output.ts:465-486`). A refusal of a
changed stage file before or during its copy now names the inspected and the
found stamp, so a recurrence identifies what changed.

**Not covered.** Copy-staged publication has the same comparison (#4009); since
#4707 it is a test fixture only (`packages/ui-sdk/tests/helpers/worker-copy-output.ts`)
and no host runs it. Which stage writer
changed `brain.db` before its copy in the earlier timing runs is #4010.
Publishing the family is still a sequence of renames, not one atomic step.

### Admitted object-pin index and near-cap recovery — 2026-10-26 (#2913)

> **Maintainer ruling (2026-10-25), option A.** Index pins by hash through an
> explicitly admitted and accounted upgrade. Ordinary collection keeps SQLite
> foreign-key enforcement enabled. Refusing the index must preserve the slower
> expiry/recovery path that can free room for it; no cap increase is allowed.

**Why an index.** The non-correlated candidate query reads pins once, but each
object-row delete still makes SQLite check the child foreign key. Its primary
key starts with `turn_id`, so that check scans every pin for each freed object.
`turn_journal_object_refs_hash(hash)` makes the foreign-key check an indexed
lookup without changing the candidate set, pin rules or deletion ownership.
Extending the purge's enforcement exception to ordinary collection was rejected
by the ruling, as was creating index pages in the unconditional startup SQL
migrations before accounting can admit them.

**Admission before storage.** The upgrade runs on the journal write worker,
through the same `BEGIN IMMEDIATE`, `synchronous=FULL` accounting as its data
writes (`function ensureIndex`,
`packages/ui-server/src/brain/journal-accounting.ts:313-353`). Under that lock,
it reserves a conservative allowance for index records, b-tree fill/interior
pages and schema/pointer-map overhead, plus the WAL capacity over the enlarged
file and all existing WAL debt, objects and reservations. It assumes no reuse
or reclamation of charged pages. If this cannot fit, it refuses before
`CREATE INDEX`. Existing WAL debt can first be checkpointed and admission
retried through the usual ledger path.

The build's sorter stays in memory and cache spill stays off, so new index
pages remain cached until the final admission. Actual page growth must fit the
reserved allowance; the normal measured page/WAL cap check then runs before
commit. An underestimate, SQL failure or interruption cannot write an
unadmitted index or temporary sort file. The connection chooses memory-backed
TEMP storage before installing its accounting triggers, only when it has no
existing TEMP objects: SQLite deletes those objects when changing `temp_store`.
A caller already owning file-backed TEMP state, or a SQLite build forcing
file-backed temps, defers the upgrade and keeps collection usable. This avoids
discarding a guard to enable an optimization. SQLite's
[temporary-file rules](https://www.sqlite.org/tempfiles.html) and
[`temp_store` behavior](https://www.sqlite.org/pragma.html#pragma_temp_store)
bind this choice.

**Refusal and retry.** The index's committed schema entry is its completion
receipt; creating it and recording its existence are one atomic transaction.
A failed or killed build rolls back, and another process or restart rechecks
existence under the write lock. A successful build is idempotent. Journal setup
attempts it without making recovery depend on success. Ordinary collection
tries before deleting, runs the existing integrity-checked path if it was
refused, and retries after the freed object bytes make room
(`collectObjects(): void`,
`packages/ui-server/src/brain/journal-store.ts:288-293`). Freeing rows alone
does not credit persistent pages: they remain charged until reclamation is
observed. Every pin and reservation keeps its object throughout success,
refusal, failure and restart, and foreign keys remain enabled on every ordinary
path. The cap and retention policy stay unchanged.

**Operational backup.** The index is derived performance state. Export omits
its exact known definition from the copied journal schema, preserving the
canonical backup schema and all journal rows. It neither drops the live index
nor relaxes validation of the image's schema. A same-named index with different
columns, or a same-named trigger, still fails validation. Restore therefore
allocates no optional index pages before journal accounting can admit them;
the restored journal builds the index through the same capacity-gated upgrade.
The backup format, migration set and public result envelopes are unchanged.

### Observation cost — 2026-10-25 (#2872)

> **Maintainer ruling (2026-10-25), option 2.** (a) Replace the six fresh
> `python3 -I -S` identity inspections per observation with one long-lived
> inspector per manager, with identical inputs, checks and refusals. (b)
> Release the previous native checkpoint after the capture is recorded,
> outside the observation hold, under an explicit cleanup owner with a bounded
> backlog and accounting of retained space; shutdown drains or reports pending
> releases. (c) A failed release keeps today's outcome: every active turn
> stops.

**Why.** After #2834 a writer's result, journal begin and journal finish
still wait for one whole observation inside the hold. On the native fixture
about 97 ms of each observation was six fresh interpreter launches for the
native manager's root identity checks, and 113 ms was the release of the
previous checkpoint, which the observation no longer needs once its capture is
recorded.

**One identity inspector per manager.** The manager starts one
`python3 -I -S` interpreter and sends it each inspection as one JSON line
(`export function createNativeIdentityInspector`,
`packages/ui-sdk/src/server/native-identity-inspector.ts:79-254`). The root
and loop-device programs are byte-identical to the ones each fresh launch ran,
which a test pins by hash. The interpreter compiles them once and runs one in
fresh globals per request, with the path as its only argument, and answers
with the program's output, its exit status and the traceback a fresh launch
printed, without the loop's own frame. The manager turns a failure into the
same refusal a failed launch produced (`async function inspection`,
`packages/ui-sdk/src/server/native-brain-manager.ts:511-524`). Every
`qualify` and `verifyOwned` still inspects the live path on every operation;
nothing is cached between requests. An interrupted, timed-out, oversized or
malformed exchange, or one with an interpreter that died, kills the
interpreter and fails that request with the outcome a killed launch had; the
next inspection starts a new interpreter. A refused startup and `close()`
stop it. A broken stdin pipe reports `unavailable` only after interpreter
retirement is joined; an overlapping cancellation retains `unknown` precedence.
The failed inspection is never replayed.

**2026-10-28 — Diagnostic source correction (#3062).** Python 3.14's
command-string source cache identifies code by filename, qualified name and
first line; the outer loop and both inspection modules collide. Formatting an
inspection with that cache can display the outer loop's statements. The
inspector now supplies active source through the public
[`FrameSummary` constructor](https://docs.python.org/3.14/library/traceback.html#traceback.FrameSummary)
and formats the resulting `TracebackException`. A startup stack summary probes
whether this interpreter exposes source for its own command string: Python
3.12 omits it, while 3.14 includes it. Explicit source follows that presentation,
including the original filename, line and column positions; no private
CPython cache API or version threshold is used. The fixed inspection texts,
per-request execution, isolation flags and fresh-launch diagnostic guarantee
remain binding. The seven rejected-path comparisons and alternating root/loop
regression run against real interpreters; this correction makes no new timing
claim about the observation measurements above.

**Releasing the previous checkpoint.** `commit()` advances the observer's
root and hands the previous checkpoint to the observer's release owner, which
releases one checkpoint at a time in commit order. The release starts as the
commit hands it over, and the hold no longer waits for it to complete. The
observation's capture is already durable then, so the
[native storage rule](native-brain-storage.md) still holds: a checkpoint is
released only after its observations are durable. Each observed root, the
brain and every managed worktree, has its own owner, and each owner keeps at
most `NATIVE_RELEASE_BACKLOG`, two, previous checkpoints retained, whether
queued or failed. An observation makes room before it takes its own
checkpoint (`async function reserveRelease`,
`packages/ui-server/src/brain/native-journal-observer.ts:605-615`): it waits
inside the hold for the oldest queued release, or, when failed releases fill
the bound, retries the oldest one inside the hold, as every release ran
before. If that retry fails, the observation is refused before it takes a
checkpoint, so the bound is never exceeded. Each retained checkpoint is charged with an upper bound of the file content
it holds that the live root no longer has: the bytes of every file version
replaced or removed since it was taken
(`releases(): NativeJournalReleaseAccounting`,
`packages/ui-server/src/brain/native-journal-observer.ts:990-993`).
Directory and other metadata extents are not counted. The store's free space,
which the `free_space_floor` scope limit reads, counts the actual extents until
each release completes. Shutdown waits for every queued release, retries
failed ones and the current root, and refuses with the identities of any
checkpoint still retained; startup recovery releases those. A release that
never settles is bounded by the manager client's transport deadline, not by
the owner.

**A failed release (revised by #3815 and #3825).** The superseded checkpoint stays
retained and charged, and its owner retries every thirty seconds without a new
observation. Its replacement observation already committed, so the failure
neither stops active turns nor makes their records partial, and admissions
continue while the retained-checkpoint bound has room. The cause and checkpoint
identity are logged and recorded in the affected turns' authenticated Activity.
Only a full backlog that cannot make room refuses the next safe observation.
When a managed worktree leaves observation at turn end or after capture fails,
the journal retains any capture whose close still fails. It retries that close
every thirty seconds until every release is confirmed. Retired captures remain
in `cleanupStatus()` and authenticated `/api/status`, with their existing
retained-byte accounting and durable last failure. The timer is unref'ed;
shutdown cancels it and drains an in-flight retry before closing the journal's
storage. Unconfirmed leases stay charged for startup recovery. A final or
uncommitted checkpoint whose first release fails during close is reported too;
its replaced-byte estimate is zero because it has no measured replacements,
while the pool still charges its actual extents. Failures taking a checkpoint,
reading its delta, capturing its versions or committing the observation retain
their existing containment.

**Tests.** A fresh launch and the shared interpreter answer each refused
inspection with the same exit status, output and traceback; every request sees
the path's current state; a dead interpreter is replaced
(`packages/ui-sdk/tests/native-identity-inspector.test.ts`). On the native
fixture, a writable checkpoint is refused by checkpoint, both sides of delta
and release, which then deletes nothing; a read-only live brain, a nested
subvolume and enabled qgroups are refused by checkpoint; one manager starts
one interpreter; and the interpreter's answers for the live root and the loop
device equal a fresh launch's (`scripts/native-proof/hosted-app.test.ts`, pi
UID 0). The private-read and stage paths' `verifyOwned` and the UUID and
transaction comparisons are not exercised there; they share the one
inspection path. The observer and journal tests prove that the hold ends
before the release completes, that queued and failed releases share the bound
and no checkpoint is taken beyond it, that the charge grows with later
replacements, that a late failure stops every active turn, refuses an
overlapping or queued admission and fails an overlapping hold, and that
shutdown drains and reports
(`packages/ui-server/tests/native-journal-observer.test.ts`,
`packages/ui-server/tests/turn-journal.test.ts`).

**Measured.** `bun scripts/prove-native-host.ts --backend=pi --app-uid=1000
--observation-timing` on the native fixture (pi, governed, UID 1000, 2,000
notes), on 2026-10-25, with the host load recorded. Median added ms with its
p95, and the median worker hold:

| | Host load (1-min, start → end) | `write_file` | `edit_file` | Writing `bash` | Journal begin + finish | Interpreter launches |
| --- | --- | --- | --- | --- | --- | --- |
| Before, run 1 | 5.9 → 7.3 | 278 / 345, held 253 | 326 / 423, held 292 | 285 / 359, held 258 | 547 / 681 | 1,334 |
| Before, run 2 | 5.7 → 7.9 | 308 / 396, held 277 | 335 / 385, held 302 | 293 / 347, held 267 | 630 / 684 | 1,334 |
| After, first slice | 8.9 → 12.1 | 186 / 208, held 147 | 172 / 232, held 139 | 222 / 341, held 182 | 347 / 779 | 1 |
| Paired before | 8.4 → 10.6 | 628 / 976, held 574 | 713 / 950, held 662 | 638 / 1,116, held 590 | 1,010 / 1,089 | 1,363 |
| Paired after | 9.9 → 11.0 | 358 / 548, held 300 | 458 / 648, held 391 | 431 / 500, held 374 | 801 / 956 | 1 |

The first slice was this change before review moved the backlog wait ahead of
the checkpoint and added the failure generation; neither runs on a healthy
path. The paired runs used the final change, back to back, after the host's
storage had slowed: a native snapshot took 31 ms in both, against 11 to 15 ms
in the earlier runs, and a proven read, which no observation touches, added
74 and 72 ms against about 30 ms before. Compare rows within a pair or a quiet
period, not across them.

The identity inspections now cost one interpreter for the whole run, and the
release no longer holds a writer's workers: a writer's added time fell by about
40 % in both comparisons, and begin's by more than half. Finish did not get
faster (236 to 251 ms before, 234 ms after in the quiet period; 525 to 610 ms
in the slow pair); what it waits for is not attributed. Neither #2834 target
is met: writers stay above 150 ms and begin plus finish above 300 ms. The
manager's own commands inside the hold take about 20 ms of a writer's hold in
the quiet period (snapshot 15 ms, the subvolume list, the qgroup check and the
send 1 to 2 ms each); the rest of the hold is not attributed
(#2915). The targets are
reported as unmet, not relaxed.

### Where an observation's time goes — 2026-11-15 (#2915)

**What is measured.** `--observation-timing` now attributes each observed
writer's worker hold and each harbour turn's journal begin and finish to their
steps. The journal reports every step of a held observation to an internal
trace (`observationTrace`, `packages/ui-server/src/brain/turn-journal.ts`),
the hold itself last, and the native manager reports each request's wait for
its single operation lock, the operation it waited behind, and its checkpoint,
release and delta steps (`trace`, `NativeBrainManagerOptions`,
`packages/ui-sdk/src/server/native-brain-manager.ts`). The app child and the
fixture's manager stamp both with `performance.timeOrigin + performance.now()`.
A checkpoint or delta step is broken down by the one manager request that
arrived inside it. The run fails unless every such step pairs with exactly one
request and each checkpoint answered before its step ended: that is the proof
that the two processes' clocks agree
(`scripts/native-proof/observation-phases.ts`). Nothing is traced unless a
caller passes a trace, and no step, check or durability write changed.
Admission's lifecycle steps gain the same new names (`observe_reserve`,
`observe_release_reads`, `observe_worktrees`, `observe_publish`,
`observe_facts`), additively.

**Measured.** pi, governed, UID 1000, 2,000 notes, on hosted GitHub runners
(1-minute load 1 to 2), on 2026-11-15. The first row is one run; the other two
ran back to back on one runner. Median added ms / p95 with the median worker
hold, and journal begin plus finish as the median / p95 of paired totals:

| | `write_file` | `edit_file` | Writing `bash` | Begin + finish |
| --- | --- | --- | --- | --- |
| This change, run 1 | 71 / 494, held 45 | 59 / 249, held 33 | 86 / 614, held 57 | 218 / 1,577 |
| Base `3f8ff293`, paired | 67 / 97, held 38 | 69 / 74, held 38 | 76 / 96, held 40 | 62 / 181 |
| This change, paired | 68 / 126, held 38 | 68 / 80, held 40 | 72 / 79, held 38 | 68 / 144 |

The paired runs show the trace costs nothing measurable. The phases cover
98 to 99 % of the measured hold, begin and finish by median, and at least
92.9 % of every single sample. In the paired run a writer's 38 ms hold is the
queue for the journal and the workers' freeze (3.7 ms), the checkpoint
(18.1 ms: qualification 4.5, the two fsynced intents 4.3, the snapshot 5.8, the
Unix round trip 2.4), the delta (3.9), content capture of the written file
(6.9), and the record, publication and facts query (about 3). Finish is the
same observation plus its end record (1.2) and object collection (0.7). The
release owner (#2872) rarely delays anything any more: a writer's checkpoint
waited behind a release in 2 of 60 calls in run 1.

**Targets.** On these runners both #2834 targets are met, at the base and with
this change: writers add 67 to 76 ms (target under 150) and begin plus finish
takes 62 to 68 ms (target at most 300). Run 1 shows what the slower host in
#2872's runs paid for. Finish's median was 139 ms and its p95 1.6 s, and almost
all of it sat in two required durability steps: the checkpoint's intent fsync
(110 ms median) or the snapshot, whichever met the btrfs writeback of the
turn's and the index refresh's dirty data first. Nothing was cut. Every
remaining phase is a qualification check, an identity check, a durability
write, a journal capture or the hold mechanism itself, and none may be skipped
or cached. Moving that writeback out of the hold is a separate question
(#4019).

## Monitoring

**Where it lives.** All monitoring is host operational state in `brain-ui.db`
and the host-private journal store. None of it goes in `brain.db`, which is
disposable, or in Markdown:

- These records describe what the host did, not knowledge the brain holds.
- Writing them into the brain would make every turn change the brain it is
  journaling.

The brain's git history stays the durable record of its content.

### Cost and budgets

**Source of truth:**

- **Per-response usage events.** Claude reports `CompletedResponseUsage`
  (`export class CompletedResponseUsage`, `packages/ui-backend-claude/src/usage.ts:11`)
  at `message_stop`. Pi reports usage at `message_end`.
- **General completed usage** is now reported for ordinary turns; autonomous
  Queue accounting keeps its separate sidechannel. The host stamps the
  additive `usage` wire receipt before presenting its shared below-turn facts.
- **The Activity recorder and its rollups** price those events under the
  [cost-tracking rules](cost-tracking.md). An unknown price is never counted as
  zero. The session total that counts unknown as zero
  (`msg.costUsd ?? 0`, `packages/ui-server/src/ws/session-catalog.ts:529`)
  must not feed any budget.

**Enforcement:**

- **At admission.** A turn is refused before launch, with the class
  `budget_exceeded`, when its session or day is already at a block limit. The
  check uses the same shape as the Queue's `admit`
  (`function admit`, `packages/ui-server/src/inbox/budget.ts:199`).
- **During the turn.** The server aborts the turn when a usage event crosses a
  block limit.
- **In Claude, as a backstop.** `maxBudgetUsd` is passed as well. The SDK maps
  it to `error_max_budget_usd` (`case "error_max_budget_usd"`,
  `stream-adapter.ts:464`).
- **Unpriced models.** The unknown portion has no invented USD price. A
  known priced lower bound may still reach a USD stop; otherwise token
  fallback is the enforceable alternative. Unknown is never treated as zero,
  and it never blocks by itself.

**Paid calls outside the agent's own stream.** A Bash call can run the `brain`
CLI's embedding, completion or image providers over and over. Those calls
produce no `CompletedResponseUsage` and are invisible to `maxBudgetUsd`. A
provider credential handed to a worker is therefore unmetered spend.

The design moves provider credentials out of workers. Paid provider calls from
a worker go through host-owned metered relays: the inference-relay pattern,
one route per provider. Each relay records usage on the turn and counts it
toward the same budgets.

Until a provider has a relay, the budget covers the agent's own inference only.
The capabilities note and the budget UI say so, rather than implying that G3
covers everything.

**How #1673 built it.** One relay serves the CLI's Gemini embeddings and
completions, Anthropic completions, and OpenAI and Gemini images; #2738 added
the Gemini Files lifecycle a local video needs, whose upload, poll and delete
attempts are recorded at zero cost because the Files API is free.
Each upstream attempt is recorded once, with the units the provider reported,
and counts toward the turn, conversation and UTC-day scopes
(`observeProvider`, `packages/ui-server/src/brain/turn-budgets.ts:514-562`).
The receipt's coverage names the relayed providers. Pricing follows the
[cost-tracking rules](cost-tracking.md#relayed-cli-provider-requests-1673):
unpriced tokens count toward the token stops, and missing usage is unknown and
never blocks by itself. An attempt is recorded as unknown spend just before it
leaves and completed when it settles, so a crash leaves it disclosed. Before
each request, and again just before dispatch, the relay asks whether any scope
is blocked and refuses with `budget_exceeded` if one is
(`providerAdmission`, `packages/ui-server/src/brain/turn-budgets.ts:850-859`).
A request that crosses a block does not stop the turn by itself, under the
ruling: each further relayed request is refused, and the agent's next
completed response, which sees the same scopes, stops the turn as any usage
over a block does. Nothing is reserved, so requests already in flight complete and
are counted; a scope can end above its stop by those requests. A credentialed
maintenance run is charged to the turn whose tool started it, otherwise to its
UTC day alone, under the brain's current policy.

**Hosted external compute (#3108).** Unlike a relayed request, an external
compute job reserves before it allocates: its instance's hourly ceiling times
its lease, against the turn, conversation and UTC-day scopes of the turn that
starts it, in one immediate transaction under core's admission lock, so two
callers cannot both take the last budget or slot. A job without a ceiling is
admitted with its cost unknown and bounded by its lease, its instance's
concurrency and the existing blocks
([ruling 4](external-compute.md#rulings)). An unavailable ledger refuses the
job. The reservation is settled once, with the provider's complete cost or as
unknown, and counts until then. Approval, data routing and credential
isolation are recorded in
[the compute decision](external-compute.md#settled-by-3108).

**Warnings.** Crossing a warn limit is recorded as a governance event. It
appears once, beside the existing cost display. It is also added to the
agent's next turn context.

**Default limits (G3), approved 2026-10-12.** The
[maintainer ruling](https://github.com/schlessera/brain-kit/issues/1669#issuecomment-6128541024)
approves turn warn $100/stop $200 and conversation/UTC-day warn $2,000/stop
$4,000. Unpriced token fallback stops are 512,000,000 per turn and
8,000,000,000 per conversation/day. Explicit policy values override defaults;
independent runtime/resource limits still apply.

The [public measured proposal](https://github.com/schlessera/brain-kit/issues/1669#issuecomment-6128436103)
uses four times the relevant observed p99, rounded upward: typed turn cost
$44.48 gives $177.92 → $200; recent complete tokens 116.52 million give
466.10 million → 512 million. Session/day known-cost lower-bound p99
$644.89/$813.45 give $2,579.55/$3,253.81 → $4,000; token lower bounds
1.5546/1.9834 billion give 6.2183/7.9336 billion → 8 billion. Warnings are
half the USD stops. The retained sample has 723 completed root session turns,
699 with known list prices. It excludes preparation, labels, cron and child
span cost; missing values and censored timeout tails limit this one workload's
measurement. Subscription effective zeros do not establish invoice percentiles
or a guarantee for every workload.

The host freezes the already admitted policy, uses the Activity calculator and
retained root rollups, and stores per-turn completed-response receipts outside
the brain. A measured new turn never takes a resumed SDK transcript's
cumulative terminal total: that can include earlier turns. Legacy Activity
rows remain historical inputs with explicit legacy attribution. Completed
responses contribute once to their server-observed UTC day; legacy history
uses its recorded start day. A terminal rollup never adds the live ledger a
second time. The concrete ledger is (`createTurnBudgets`,
`packages/ui-server/src/brain/turn-budgets.ts:660-882`).
Known priced lower bounds survive an unpriced model joining;
unknown usage alone never blocks. A token fallback remains enforceable.

The same receipt drives next-turn warning and single disclosure.

> **2026-10-16 — Implementation context.** The former routine
> [`inferenceBudgetNote`](https://github.com/schlessera/brain-kit/blob/53258a203d37ab32ae211c5f645cb32e2b3898d1/packages/ui-server/src/brain/turn-budgets.ts#L196-L198)
> appended running totals to every governed prompt. #2051 removes that suffix
> and strips its exact legacy shape only during UI replay, before local-command
> and message-metadata joins; saved provider transcripts remain unchanged.
> #2047 owns session-stable limits and actionable notices in new tail context.

Crossing keys retain once-only warning events by scope,
identity, unit and threshold. Conversation blocks offer the existing reviewed
handoff; a new conversation does not reset the day. Day stops display the
server's next UTC midnight. Neither stopped inference nor unavailable
accounting automatically retries. Warning arrivals do not steal focus and are
visual only in genuine voice; speech cannot grant a continuation. Autonomous
Queue budgets keep their existing admission and containment semantics.

### Scope caps (G4)

The policy's `scope` limits apply per turn to:

- distinct paths changed in the brain, outside `workspaces/`;
- bytes written, in the brain and workspaces;
- wall time;
- tool calls.

They have built-in defaults, chosen the same way as the budget defaults.

**Changed files need live observation.** A start and end snapshot only reports
the count afterwards; one Bash call can change thousands of paths and keep
running. So while a `governed` turn runs, the server takes warm snapshots at
each tool completion and every 15 seconds; each costs 20–104 ms at the
measured sizes.

When a cap is exceeded mid-call, the server freezes the worker's processes.
It uses the cgroup freezer when a cgroup is delegated, and otherwise stops the
process tree inside the worker's PID namespace. Then it escalates. The
permitted overshoot is what one observation interval allows, and the event
records it.

**When an interactive turn reaches a cap,** it pauses on the existing ask-user
card, which states what was reached and offers continue or stop:

- **Continue** raises that cap once for this turn and resumes the frozen
  processes.
- **Stop** ends the turn normally, with its journal intact.

**A voice turn cannot grant.** It stops at the cap and says so; the user
continues by asking again. **An autonomous turn** keeps its own limits from the
Queue.

Reaching a cap is recorded as a governance event and as a roadblock.

### Approved scope defaults and finite recovery — 2026-10-12 (#1670)

The [maintainer decision](https://github.com/schlessera/brain-kit/issues/1670#issuecomment-6128541457)
selects 500 calls (4 × observed p99 118, rounded upward) and 120 wall minutes
(4 × successful-turn p99 21.09 minutes, rounded upward). The call sample has
148 turns with complete retained detail; the successful duration population
has 699 turns. The all-outcome timeout tail was censored, not an uncapped
measurement. The 1,000 distinct-path and 4 GiB byte defaults are explicitly
provisional maintainer choices because historical distributions were absent.
Policy overrides remain supported; independent hard limits are unchanged.

Continue adds the original cap exactly once per dimension in the turn, with
the finite ceiling displayed first. It is offered and accepted only while the
latest reliable observation is strictly below that ceiling. Equality or a larger
overshoot exhausts the finite recovery and shows its exact Stop-only reason;
submission rechecks headroom without consuming a refused grant. Incomplete
observations cannot establish headroom. A second hit for that dimension is Stop-only;
other dimensions retain independent grants. The existing max(5%, 2 GiB) free-space
floor is Stop-only. True voice stops, dictation is interactive, and Queue authority
is unchanged. Paused work remains paused with an authorized session client;
30 minutes with none connected stops it. Reconnect never resumes it. Restart
ends work and records interruption; event/turn/session-bound authenticated
replies are idempotent and expose answered-elsewhere/ended-before-answer receipts.

The monitor consumes the existing shared journal snapshots and the adapters'
parent lifecycle. It confirms cgroup freeze where delegated, otherwise STOP/CONT
of the verified worker namespace process tree. The trusted bubblewrap PID-1
reaper stays responsive to parent death while agent processes are stopped.
Periodic observation briefly freezes currently productive owned workers before
retaining changed versions. It resumes only those temporary holds whose turn
still has authority and has no cap pause; existing paused work never resumes.
Capture failure ends held work. This keeps cold retention cost from delaying
actual process freeze beyond the observation interval. The recorded observation
time follows capture and may be later than actual freeze; it is not relabelled
as the instant the writer stopped.
A frozen snapshot records observed overshoot. Bytes count captured changed
regular-file versions; snapshots do not capture overwritten intermediate writes,
and incomplete snapshots never imply zero or complete coverage.

The approved interaction reuses the in-turn ask-user card and the single
under-turn Disclosure. There is no free-text grant. Arrival never steals focus;
a local activated answer focuses its receipt only in the same active chat.
Disconnected/pending actions state their reason, and lost/failed receipts have
manual readback/recovery. Escape does nothing to the server operation. Exact
numbers wrap at the approved 320 CSS-pixel minimum and at 200% zoom in both
themes, with 44px targets and reduced motion. The picker exposes the actual
limits from the same policy inputs and states independent hard limits.

### Tool and command audit

**What exists.** The audit trail is the Activity span record: tool name, the
full input up to its cap, output and approval decisions
(`"tool_input"`, `packages/ui-server/src/activity/recorder.ts:368`).

**What changes:**

- **Retention.** Span detail is pruned after 7 days. Policy blocks and their
  inputs also become governance events, which follow the retention of the
  session.
- **Blocks.** The policy's `commands.deny` refuses a matching Bash input in the
  permission hook. `commands.confirm` adds to the existing confirmation
  patterns, using the same compiled-pattern mechanism. This introduces no new
  hook interface.

### Network egress

**Today.** Interactive and voice workers share the host's network namespace,
so nothing in them can be recorded or limited.

**The design.** A `governed` or `strict` worker gets `--unshare-net` and a
server-owned egress proxy, bind-mounted as a Unix socket in the same way as
the inference relay. The relay's `observe` hook already exists but is not
connected (`observe?(event`, `packages/ui-sdk/src/server/inference-relay.ts:66`).
Inside the worker, a small loopback listener forwards to the socket, and
`HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY` point at it.

**What the proxy does:**

- **TLS.** It handles `CONNECT` only, with no interception, and records host,
  port, bytes and duration.
- **Plain HTTP.** It forwards the request and records the method, host and path.
- **Limits.** It applies the policy's allow and deny lists and the per-turn
  byte cap.
- **Defaults.** The default mode is `record` with every host allowed, which
  keeps today's reach.

**Measured facts and gaps:**

- **Claude CLI.** The bundled CLI (0.3.292) reads `HTTPS_PROXY`.
- **Bun.** The earlier source observation that fetch ignored proxy variables
  is historical. Offline 2026-10-16 qualification with installed Bun 1.4.2
  captures automatic HTTP_PROXY forwarding through the Unix transport in real
  governed and strict workers, alongside explicit-proxy and curl controls.
  This does not supply ordinary inference authentication, endpoint or billing
  qualification; those still require their native relay proof.
- **SSH remotes.** They need a `ProxyCommand` helper that tunnels through
  `CONNECT`.

**The gate.** The egress child must show that each first-party path works
through the proxy before the namespace is unshared by default:

- Claude and pi inference;
- `git` over HTTPS and SSH;
- `curl`;
- the `brain` CLI's providers;
- headless Chromium.

Until that measurement passes, the capabilities note says that egress is
unrecorded.

**Measured 2026-10-22.** Git over HTTPS and SSH, `curl`, the `brain` CLI's
embedding provider and headless Chromium all pass through the proxy in a real
governed worker. SSH uses a first-party CONNECT helper that the worker
bootstrap sets as Git's `ProxyCommand` (`sshProxy`,
`packages/ui-sdk/src/server/egress-worker-entry.ts:41-53`). Pi inference
through the relay passes as of 2026-10-23. The socket walk passes now that all of
`/var` is masked: before that, a host socket under `/var/snap` accepted a
connection. The results are in
[agent-workers.md](../hosting/agent-workers.md#first-party-path-measurement-1665).

**Activation with stated gaps — 2026-10-22.** The gate allows default-on when
each failing path's gap is stated in the capabilities note. Governed and strict
Claude turns therefore get their own turn proxy and the host inference relay
by default, but only on a host with managed native storage
([maintainer ruling](https://github.com/schlessera/brain-kit/issues/1665#issuecomment-6341676954)).
The relay needs the startup view that the native manager acquired with its
stage operations; a turn admitted without one keeps its current network
(`isManagedWorkerStartupView`,
`packages/ui-sdk/src/server/worker-startup-view.ts:50-54`). Worker-host status
reports which applies as `governed.egress`. Making the relay work without
managed storage is follow-up work. Each connection is recorded as a governance event, and a recording
failure ends the turn. Without a governance recorder the policy still applies
and only the records are absent (`prepareTurnEgress`,
`packages/ui-server/src/brain/turn-egress.ts:220-725`). The note says egress is
recorded only when the backend actually routed the worker through the proxy.
API-key Claude profiles (2026-10-22) and pi turns (2026-10-23) are routed
too. A pi turn whose credential the relay cannot carry is refused rather than
left unrecorded ([pi endpoint routing](pi-endpoint-routing.md#host-held-credentials-on-the-turn-proxy)). The
socket walk passes since all of `/var` is masked, so the note states no
reachable-socket gap.

**Host Unix sockets.** A private network namespace does not stop `connect()` to
a filesystem socket that is visible through the read-only host root: a Docker
socket, a session bus, an SSH agent or a host proxy. Each of those is an
unrecorded way out, and some reach privileged host effects. The launcher
already masks `.git` in restricted workers for exactly this reason
(`function maskedGit`, `packages/ui-sdk/src/server/worker-launcher.ts:434`).

`governed` and `strict` workers therefore mask the host's runtime and state
directories with empty read-only tmpfs mounts. Maintenance workers share the
same host mask set:

- `/run`, all of `/var`, `/tmp/.X11-unix`;
- every home directory except the brain's own path;
- `/root`, `/mnt`, `/media` and `/srv`.

The maintainer's 2026-10-22 ruling on [#2633](https://github.com/schlessera/brain-kit/issues/2633)
includes `/var/tmp`, `/var/spool`, `/var/snap` and future layouts below `/var`.
There is no `/var/tmp` exception. A read-only host mount still permits socket
connections, so selected subdirectory masks cannot provide this boundary.
The worker's private `/tmp` and the other host masks remain in place.

After the masks, the launcher re-binds only the explicit runtime inputs the
worker needs, read-only, with the same resolution the restricted envelope uses
(`export function restrictedReadPaths`, `packages/ui-sdk/src/server/worker-launcher.ts:3575`):

- the Bun executable;
- the backend entry's package, its `node_modules` chains and linked workspace
  packages;
- the bundled agent CLI.

This keeps a Bun or package install under `/var`, a home directory or `/srv`
working without exposing the whole masked ancestor. These are explicit file
and package-directory binds, not a general exception for their parent.
Compatibility proof executes a Bun binary bound from `/var/lib`, reads an
explicit regular-file input there, refuses a write to that input, and checks
that neighboring host sockets remain unreachable. The governed and strict
filesystem walks permit only the admitted relay and proxy sockets; the
credential-free maintenance walk permits none.

### Private-state masks beneath inaccessible parents — 2026-10-17

A separate-UID worker cannot create an empty mask mount target below a
server-owned directory that it cannot search. The launcher covers the highest
such ancestor with empty tmpfs instead; it never binds that ancestor's real
contents. Search permission uses the helper's primary shared group class when
that group owns the directory, including when only the other class has execute
permission. Existing canonical aliases and nested masks fold into that cover
(`maintenanceMounts`, `packages/ui-sdk/src/server/worker-launcher.ts:624-705`).

This supports disjoint private-state layouts, including a nested operational
database below a server-owned `0700` parent. New ancestor coverage that would
intersect the brain or a required read-only runtime refuses before payload
start. Existing no-helper masks, runtime aliases and read-only mask retention
remain in place. It grants no broader HOME access or shared-group permissions.

The real-helper controls exercise private file/socket refusal, group-class
`0701` search, canonical aliases and brain/runtime overlap refusal. Actual
managed-server/native SDK/WS turns also complete with the nested database.
Profile qualification observes the canonical admitted profile and the backend's
actual sandbox independently of the requested profile. Explicit strict remains
a separate control. A successful direct helper launch does not establish that
every CLI or index consumer can use the same stage, and grants no default OAuth
activation.

### Protected maintenance metadata and concrete Git inputs — 2026-10-17

The host cannot enumerate a worker-owned `0700` merged stage. Credential-free
maintenance obtains only the required environment-name and alias metadata
through the retained manager's existing fixed-UID stage reader. The asynchronous
owner prepares each concrete command; the synchronous launcher consumes its
private plan once, bound to the stage/checkpoint, keeper identity, command and
stage generation. Stale, foreign, closed or unprepared protected inputs refuse
before payload (`prepareNativeMaintenanceMasks`,
`packages/ui-sdk/src/server/worker-native-output.ts:235-267`),
(`consumeNativeMaintenanceMasks`,
`packages/ui-sdk/src/server/worker-native-output.ts:290-305`).

Configured-helper credential-free maintenance uses the same verified launcher
as agent workers. It retains one execution view and binds the owned stage drain
before setup can spawn a worker, so setup failure also preserves unresolved
cleanup authority. Credentialed and no-helper maintenance keep their existing
paths (`launchMaintenanceWorker`,
`packages/ui-sdk/src/server/maintenance-worker.ts:406-526`).

The frozen Git adapter is concrete first-party input. Its bounded installer
places only its fixed files in an initially absent private control directory
inside the existing attested stage. Each consumer sees the fixed Git target
read-only; its writable stage alias is concealed and the control directory is
excluded even from default-scope publication. This changes no source modes,
manager reader authority or helper protocol (`prepareMaintenanceGitInput`,
`packages/ui-sdk/src/server/maintenance-worker.ts:173-216`). Required lower Git
metadata must still support the actual consumer operations; safe.directory is
an exact host-selected-root check, not permission to write an unmapped inode.
For the three fixed Git mask targets, originally absent directories are created
only by the owned first-party installer and registered against the retained
checkpoint and stage. Each command revalidates their identity and emptiness;
publication also checks live absence and excludes only those exact validated
empty directories. Protected descendants and unregistered changes still refuse.
Partial installation poisons the disposable stage; cleanup retains the existing
owned drain (`validateGitScaffolds`,
`packages/ui-sdk/src/server/worker-native-output.ts:769-792`).

### Owned runtime placement beneath `/tmp` — 2026-10-14

The maintainer's ruling on #1844 selects support for a host-installed owned
runtime beneath `/tmp`. The launcher installs private turn temp first, then
retains only the existing concrete runtime closure read-only: the executable,
its owning package, dependency directories and resolved workspace packages.
Canonical locations and the installation aliases needed to execute them remain
available. Internal callers without a named profile use the same closure;
profiled, restricted, maintenance and mirror-transport callers keep their
existing authority and explicit read envelopes.

A runtime location cannot overlap reserved scratch, runtime state, writable
areas, XDG, maintenance HOME/state/output, relay/proxy, fresh procfs or device
mounts. Names, canonical targets and ancestors/descendants are checked before
dispatch, including unresolved final entries beneath an aliased parent. A
collision names the offending location and asks for a separate installation
directory. Runtime retention also reapplies explicitly masked private files
and subdirectories through retained aliases. It does not restore unrelated
host-temp siblings or make runtime bytes writable.

The concrete checks and mounts are in (`validateRuntimePlacement`,
`packages/ui-sdk/src/server/worker-launcher.ts:1410-1421`),
(`temporaryRuntimeMounts`, `packages/ui-sdk/src/server/worker-launcher.ts:1422-1475`)
and (`runtimeMaskOverlays`, `packages/ui-sdk/src/server/worker-launcher.ts:1478-1507`).
Alias restoration recognizes names already supplied by a read-only bind or an
explicit system-view symlink. It does not mount a canonical executable over an
existing alias such as `/bin/sh`; missing owned temporary paths still receive
only their narrow read-only binds.

Broad host-temp binding would reveal other workers and operator state; blanket
relocation would reject the selected supported placement. Neither is the
chosen correction. Private temp sizing, namespace/capability restrictions,
brain permissions, active host masks and cleanup retain their original rules.

The original report at `5dc2595ca07042f2e2024c95bbc361f31637559f`
recorded 285 passing experiment tests and two pre-request exit-127 failures;
moving the same bytes outside `/tmp` passed eight tests / 76 assertions. Those
historical controls identify the placement boundary, rather than qualifying
the eventual correction. The retained regression additionally executes equal
native bytes inside, outside and through an installation alias in every
applicable launcher mode, and captures actual installed Claude requests in a
loopback-only network namespace. No inference service or production store is
used. #1901 records this support amendment alongside #1844's implementation.

The mounts go on in a fixed order:

1. the masks;
2. the runtime rebinds above, all read-only;
3. the brain and the named writable areas, each with its profile's own
   permission (read-write for `governed`);
4. the protected-path and provider masks on top.

A brain under a masked home directory is therefore restored as writable, not
read-only.

The only sockets a worker keeps are the approved relay and proxy sockets. The
egress gate includes a probe that walks the worker's visible filesystem for
sockets and fails on any socket not on that list.

## The remaining guardrails

### Resource limits (G1)

Each `governed` or `strict` worker gets limits that always apply:

- **`rlimit`s**, set before the worker command's `execve`: private memory,
  number of processes, file size and open files. They need no privilege.
  `prlimit` sets them as the first program inside the worker's user
  namespace, where `RLIMIT_NPROC` counts only the worker's own tasks. The
  memory bound is `RLIMIT_DATA`, not `RLIMIT_AS`: Chromium reserves over a
  terabyte of address space and failed under every `RLIMIT_AS` that would
  bound anything (#1660,
  [measurements](../hosting/agent-workers.md#resource-limits)).
- **A cgroup v2 limit** on CPU, memory and pids, but only when the host
  delegates a cgroup to the server. Docker and rootless hosts may not. The boot
  probe (#1632) reports which limits are in force. Like the namespaces, a
  missing cgroup is stated, not silently assumed.
- **Sized tmpfs mounts** for turn temp and runtime state, owned by #1621 and
  #1625. They are the disk-side instance of the same class.
- **A free-space floor** for the persistent writable areas: the brain,
  persistent scratch and workspaces. `RLIMIT_FSIZE` bounds a single file, not
  the total, and project quotas need privilege the server does not have.

  So every scope observation also reads `statfs` for the brain's filesystem,
  and counts bytes written to scratch and workspaces since turn start. Below a
  free-space floor (default: 5% or 2 GiB, whichever is larger), or above the
  turn's byte allowance, the worker is frozen and the turn escalates, exactly
  as a scope cap does. The overshoot is bounded by one observation interval at
  the worker's write rate. That is an enforced bound, not a hard quota, and
  the record says so.

**2026-10-22 — Running-turn fixture capacity (#2394).** The
[maintainer selected A1](https://github.com/schlessera/brain-kit/issues/2394#issuecomment-6329550380):
fixtures that require real running turns explicitly check their brain's actual
filesystem before the first turn, using the shared test-only helper and the
unchanged `max(5% of total, SCOPE_FREE_BYTES)` floor. A named refusal reports
the path, available/required bytes and a sufficiently provisioned `TMPDIR`
remedy. This attributes low-capacity test failures before a recovery timeout;
it changes neither the production floor nor its Stop-only semantics. There is
no blanket fixture-factory check, automatic provisioning or fake `statfs` in
runtime proof. See [the capacity recipe](../process/testing.md#capacity-for-fixtures-that-require-running-turns).

Defaults are generous. A worker that hits a limit fails that step, and the
failure is recorded as a roadblock.

### Data-to-provider routing (G2)

The policy may name which paths or document types may reach which inference
provider:

```yaml
providers:
  - paths: ["me/**", "finance/**"]
    allow: [anthropic]
```

**Whole-folder sequencing (maintainer, 2026-10-16).** Whole-folder exclusions
are qualified first, preserving the live brain and existing shared-writer
concurrency. Literal `folder/**` selectors need stable roots and ancestors in
every writer view: a private tmpfs attached to an old directory does not hide a
replacement directory created by a peer. Newly admitted governed workers retain
these directories with read-write self-binds; shared gate plans inherit active
peers' roots across policy removal. Host publication independently refuses root
or ancestor removal/replacement, since worker mount points cannot constrain host
syscalls. Contents and permitted siblings remain writable. Missing or aliased
folder topology is not invented through placeholder creation or overlays.
Resolver-owned folder qualification is private and tied to the exact brain
identity; public layout facts or copied layouts cannot mint folder mounts.
The governed live launcher verifies the actual retained mount points and inode
identities through its authenticated, still-gated worker view. A host-path check
before spawning does not prove what bubblewrap subsequently mounted. Unknown
views refuse before payload start. Across UIDs the kernel refuses the server
the worker's `/proc/<pid>/root`, so the separate-UID broker supplies one
gated brain view instead (below); its state/temp authority is not repurposed
into generic process inspection. This closes a launch-time check/mount gap
without claiming complete active-peer or protected-reader admission.

**Separate-UID brain view — 2026-10-23.** The maintainer selected a one-shot
broker view on [#2696](https://github.com/schlessera/brain-kit/issues/2696).
The launch request names one view path, and the helper accepts it only as
that launch's own `--bind <brain> <brain>`. Before release, a new `view`
operation runs as the worker UID, like mount acquisition. It opens that path
inside the authenticated worker's root, after the same PID/start, UID,
ancestry and PID-namespace checks, and hands the directory to the same-UID
coordinator. The server checks the handle's mount ID against the worker's own
mount table: it must be the top mount at the brain path. It then runs the
unchanged comparison of brain, pins, empty masks and the private index
relative to the handle (`function requireWorkerBrainMount`,
`packages/ui-sdk/src/server/worker-protection.ts:662-673`;
`export function verifyWorkerFolderMounts`,
`packages/ui-sdk/src/server/worker-protection.ts:677-743`).
The server returns the handle before release, and the coordinator refuses to
release the start gate, or open a second view, while one is held
(`if operation == 'release':`,
`packages/ui-sdk/src/server/worker-identity-program.ts:206-226`).

The view grants observation of exactly what the gated worker sees at its own
brain path, and nothing the server cannot already read: the live brain, the
server-owned private index and empty masks. The helper supplies no identity
numbers for the server to trust. A handle from the host shows the same
self-bound inodes, so the mount-ID check is what refuses it. Before release,
only trusted bubblewrap runs in the worker's namespace, so the payload cannot
shape the view. A helper without the operation refuses the launch before
payload start. Every governed worker on a host shares the one worker UID. A
running payload of another turn cannot reach this gated worker: that payload
sees only its own PID namespace and `/proc`. A shared worker UID is therefore
not a boundary between concurrent turns, and this view does not claim one.

Known-unsafe active peers refuse new governed folder admission: legacy or
missing-root plans cannot retain the requested topology. A retained descendant
also pins its ancestors, while an ancestor alone does not pin arbitrary children.
Unknown checking capability refuses. Existing peers continue, nested shared
maintenance stays admissible, and strict consumers keep their existing path.
A peer whose plan only lacks a root is waited for, up to
`PEER_FOLDER_PLAN_WAIT_MS`, before it refuses (#2832): a type selector's folders
are planned only once a turn has translated it under the current policy hash,
so writers admitted before that translation predate them, and every later
writer inherits them from the held plan
(`waitForPeerFolderPlans`, `packages/ui-server/src/brain/writer-gate.ts:630-645`).
The translation is recorded in the UI database, so after the first one under a
policy hash, writers in every process, the cron runner's and a restarted
server's included, plan its folders without waiting (#2836).
Successful plan checks remain nonattestation and cannot authorize a protected
reader; complete active-writer provenance remains required.

These are topology primitives, not complete privacy admission or recipient
proof. Gate root sets are plans rather than attested mounted identities; legacy
writers, races with unqualified peers, policy changes, copies in history/indexes
and server tools all need qualification before worker routing can activate.
Actual recipients cannot be inferred from cost routes or model/vendor labels.
Arbitrary type/glob exclusion criteria remain required; this sequencing does not
waive them or approve different writer concurrency or filtered content overlays.

**Agent turns.** Paths not allowed for the turn's provider are masked in its
worker. A directory is masked with an empty read-only tmpfs, and a single file
with a read-only bind of `/dev/null`. Permitted siblings stay visible. The
capabilities note lists what is masked.

**Copies of the same content are filtered too.** The working tree is not the
only copy:

- **The index.** `brain.db` holds document bodies. A turn with masked paths
  gets the real `brain.db` masked, and a turn-private, **writable** filtered
  copy without those documents in its place. The CLI's capture and index
  commands open the database for writing, so a read-only copy would break
  them. The copy is disposable. After the turn the server reindexes the real
  index from Markdown, in a maintenance worker, so captures made in the turn
  reach it.
- **Git history.** The `.git/` directory carries committed versions. Such a
  turn sees `.git/` masked, as restricted turns do, so history is unavailable
  to it.
- **Server tools.** Search, read and context tools refuse masked paths for
  that turn, with a named refusal.

Setting a provider restriction therefore costs the affected turns git history,
and the user is told so when the policy is checked.

**The index directory (maintainer, 2026-10-22, #1668 option B).** A file mask
cannot hide the real index robustly. Every copy of the index used to be a
loose root-level file: `brain.db`, `-wal`, `-shm` and `-journal`. Unlinking or
renaming a mount point from another mount namespace detaches that namespace's
mount. Measured with bubblewrap on kernel 6.18: worker A binds a private file
over `brain.db-wal`, peer B runs `rm` on the path and recreates it, and A then
reads B's file. The trigger is not only a hostile peer. A peer's turn ends, the
shared plain `index` refresh runs, and native publication renames the rebuilt
`brain.db` over the live path. That detached a restricted worker's mask
mid-turn and exposed the full index. A sidecar SQLite creates later cannot be
masked in advance at all.

So the index moved into its own directory, `<brain>/.brain-index/`, which holds
the database, its SQLite sidecars and the embedding lock. It is then a whole
folder like any qualified provider folder:

- **Every writer retains it.** While the policy names provider folders, the
  retained topology (`retainedFolderRoots`) adds `.brain-index`. Governed
  writers self-bind it read-write like a provider root. Shared gate plans carry
  it, so peers lacking it are refused. Native publication refuses to remove it
  or replace it with a non-directory. Its contents stay writable, so SQLite's
  cross-process locking and the post-turn shared `index` refresh are
  unchanged. A refresh renames files *inside* the directory, which no longer
  detaches anything mounted *over* it. Like a provider root, `.brain-index` stays
  in the plans an active peer passes on after the policy is removed: a
  scheduled Git publication admitted beside a still-running turn inherits
  `[".brain-index", <provider roots>]` and refuses to remove the directory that
  turn's private index is mounted over (#2705).
- **The host creates it.** Retention needs an existing, unaliased directory.
  The index directory is the one retained root the host creates before
  admission, with the brain root's permission bits. It holds nothing
  authoritative, so this invents no content. Provider folders themselves are
  still never created.
- **Migration is a rebuild.** `brain.db` is disposable, so nothing is moved.
  The first writable command creates the directory and `brain index` fills it.
  The old root-level files are ignored. They still hold document bodies, so
  ui-server deletes them at boot and starts one index run, and `brain doctor
  --fix` deletes them for a CLI-only brain. The 0.44.0 release raises
  ui-server's content CLI floor to 0.44.0, so no CLI keeps writing the old path.

This was chosen over pinning the four root-level files in every writer (A).
That would protect `brain.db`, change refresh and publication semantics and
leave placeholder files in the root. It was also chosen over running
restricted turns on the strict checkpoint view (C), which reverses the
2026-10-16 live-model sequencing, and over refusing such turns outright (D).
The contract change is recorded in the
[integration contract](../integration-contract.md#index-directory-breaking-0440-1668).

**Denied turns, before recipients are proven (2026-10-22, #1668).** No
ordinary turn has a proven recipient until #1665 delivers per-credential
exact-origin authority, so a provider rule denies every hosted interactive and
voice turn, and admission applies the masks to all of them. Since #2695
("Allowed recipients" below) this describes every turn a rule denies, and
every turn without a proven recipient:

- Each literal `folder/**` root present in the turn's view is an empty
  read-only tmpfs, laid after the retention pins (`providerMaskMounts`). The
  launcher's pre-payload check accepts a masked root only if it shows an empty
  mount rather than the retained directory, and `.brain-index` only if it is
  the private index's own inode.
- `.git` is hidden as in restricted turns.
- The private index is not a filtered copy of the real one. Rows deleted from
  a copy survive in SQLite free pages, FTS5 segments and vector shadow tables,
  so it is built from nothing. Before the payload, the brain's own CLI runs
  `brain index` in a credential-free worker on the strict immutable view with
  the same masks and only the private directory writable. The masked documents
  never enter it. It is keyword-only, and a build that fails or times out
  leaves an index that can only hold what the masked view showed. The private
  index is read-only to the agent (maintainer, 2026-10-25, #2848): its in-turn
  `brain index` and `brain` CLI captures fail, and the host adds the turn's own
  applications instead ("A turn's own applications reach its reads" above).
  After the turn, the shared refresh rebuilds the real index from Markdown.
- **Reuse across turns (maintainer, 2026-10-24, #2833 option C).** A clean
  build costs 28-36 s on 2,000 notes, so hosted admission keeps one complete
  build as a base and reuses it while it provably equals a clean build of the
  turn's final startup view (`createPrivateIndexCache`,
  `packages/ui-server/src/brain/private-index-cache.ts:489-951`):
  - *Identity.* A base is keyed by the brain's canonical path, the policy
    hash, the masked folders, the proven recipient, the operational mask
    paths, the build's argv, the runtime version and the change stamps of any
    absolute file the argv names (`privateIndexCacheKey`,
    `packages/ui-server/src/brain/private-index-cache.ts:115-129`). Any change
    to one is another base. The default command is the brain's own CLI, which
    the delta covers.
  - *Freshness.* A base retains the native checkpoint it was built from. The
    turn's final view is compared with it through the manager's `--no-data`
    send delta, which the kernel derives from both sealed roots; the parser
    must reach `END` and EOF and the helper must exit 0, or the turn builds
    from nothing. Timestamps and the turn journal play no part.
  - *Reconciliation.* Changes inside the masked folders, `.brain-index`,
    `.brain-cache` (#2725) and `.git` cannot change what the masked build reads, nor can changes inside
    `.brain/` and `.brain-ui/` (scratch, pins, inbox staging): the build sees
    those two as empty folders, as it sees masked ones. A renamed or replaced
    directory is expanded in both roots, and a directory, or the root, whose
    mode, owner, group or extended attributes (ACLs) changed takes a clean
    build, since that changes what the build's worker may read. If the only
    other changes are new `.md` or asset files on unhidden paths, the turn's
    copy is updated by the brain's own incremental `brain index`, which must
    report nothing updated or deleted, and becomes the next base. Anything
    else (a file changed, removed, moved into a masked folder, given a second
    name, or any other new file) takes a clean build
    (`classifyPrivateIndexChanges`,
    `packages/ui-server/src/brain/private-index-cache.ts:264-342`). Nothing
    is ever deleted from a base: a deleted row's bytes survive in SQLite free
    pages, FTS5 segments and the WAL, so text that leaves the masked view only
    ever leaves through a clean build. Physical non-disclosure is not claimed
    for any other path. A configuration that imports from `.brain/` or
    `.brain-ui/` no longer loads in the private index build.
  - *Isolation.* The base is a server-owned `0700` directory of read-only
    copies under the server's temporary directory, which every worker sees as
    its own empty `/tmp`; on a `TMPDIR` outside `/tmp` and the masked
    operational-state paths, no base is kept and every restricted turn builds
    from nothing. Each turn gets its own copy, which only the host's updater writes. The kernel change
    stamps of the base's files are recorded when it is sealed and checked
    before and after every copy; a base changed anyway is discarded and
    rebuilt.
  - *Bounds and cleanup.* At most two bases (each one index copy and one
    retained checkpoint), least recently used first, enforced when each turn's
    reconciliation finishes; a base a turn is reconciling is never dropped
    under it. A base idle for 30 minutes, and every base at server close,
    releases its checkpoint. A retained checkpoint is a native root lease like
    a turn's, so a crashed server's are released by dead-owner recovery, and
    its base directories are removed by the next server's cache. A partial
    build is served but never kept. Losing a base costs one clean build;
    `brain.db` stays disposable.
  - *Advancing off the turn path (maintainer, 2026-10-24, #2833 option B).*
    After each post-turn index refresh, every kept base is brought to a fresh
    checkpoint of the live brain, in its key's chain, so a turn admitted
    meanwhile waits for it and then reuses it (`advanceBase`,
    `packages/ui-server/src/brain/private-index-cache.ts:802-891`). It
    reconciles exactly as admission does, with the same classifier and stamp
    check: an unchanged view rebinds the base; new notes are added by the
    incremental index in a staging directory beside the bases, which must
    report nothing updated or deleted and then becomes the base itself
    (`0700`, stamped, bound to the new checkpoint); a changed, removed or
    masked document takes a clean masked build there. A change beyond
    Markdown and asset files may change the configuration and so the masks
    a type selector decides, which only admission translates again: it drops
    the base, as do a tampered base, an unreadable delta and anything else
    unproved, and the next turn builds from nothing. A failed or unproved
    update or build keeps the old base bound to its own checkpoint. A base
    built with a document that has a selected type outside its folders is
    never served: every later view either still holds that document, which
    admission refuses, or changed it, which rebuilds. Closing the server
    aborts an advance in flight. Advancing is not use: a base no turn has
    used for 30 minutes still expires, and an advance never renews it.
  - *Cost.* The first restricted turn after start, or after a change that
    drops the base, pays the full build plus one copy of the index. A warm
    turn whose base has advanced pays the delta and one copy, also after
    the previous turn added or edited notes; the incremental run (graph
    precompute and full-corpus hash dominate it) and any clean rebuild run
    after the turn. Measured figures are in #2833's pull requests.
    Autonomous turns still build their own index each run.
- A policy whose provider rules name a document type, a non-literal glob or a
  single path refuses admission with `ProviderPolicyRefusedError`, naming each
  selector, per the 2026-10-16 ruling. The 2026-10-23 ruling below narrows the
  refusal to selectors that do not map exactly onto folders.
- **Host bridge tools refuse masked paths (#2690).** These tools run on the
  server, outside the worker's mounts, against the real brain, so the masks
  alone do not cover them. The admitted turn's masked roots
  (`sandbox.providerMasks.folders`, the one matched set below) reach its bridge, and every bridge path
  that reads or writes brain content checks the named path before opening
  it: `brain_read_base`; the six application tools, before approval for every
  named target and an archive's destination (dry run included), while capture
  planning, in process or in the isolated maintenance worker, sees masked
  documents as absent and its chosen destination is checked before it is
  opened; share completion (its filed documents and
  retained originals, checked before its transaction so the refusal's event
  is kept); image masks (the image and its mask file), whose scratch prune
  also keeps a masked folder's files; `inbox_add`, which stages and
  reconciles under `.brain-ui/inbox/` and refuses when a mask is at, above
  or inside that directory or the directory resolves into one; and policy proposals (the policy file, when a rule masks
  its folder). The match is case-sensitive, by whole segments, after
  `.`/`..` are resolved; aliases need no extra rule, because each route opens
  its directory chain with `O_NOFOLLOW` and accepts only a regular file with
  one link. A refusal is the named `provider_masked` error the agent sees and
  one `provider_mask_refusal` governance event per call, naming the tool, the
  path and the `providers` rule whose selector maps onto the folder. Search and context need no host change: the
  in-worker CLI and the `brain` MCP server already read the private index.
  `inbox_list`, `inbox_get` and `query_activity` read the server's own
  database, not brain paths; see the activity record and inbox items below.
  Capture planning runs on the turn's own data tree and private index, in a
  masked credential-free worker (#2846), so it never reads a masked document.
  A capture it would file under a masked folder still refuses by name when it
  is opened, which tells the agent such a destination exists.
- **Autonomous turns (#2691).** A restricted turn is denied the same way. Its
  admission reads the same process-local last-valid policy as hosted turns
  (`governancePolicyReaderFor`, keyed by and reading the brain's canonical
  path) and translates its selectors exactly as hosted admission does,
  including types through the same taxonomy worker and frontmatter check
  (`translateProviderTypesInView`). It refuses the rest with
  `ProviderPolicyRefusedError`: an unsupported path selector before the host
  probe or any worker, an untranslatable type once the taxonomy worker has
  answered, and a hardlink out of a masked folder (#2700) refuses as for hosted
  turns, checked on its startup view and the live brain. The envelope's brain is the immutable startup view, so no peer can replace a
  root under it and no retention pins are needed: each present masked folder
  is an empty read-only tmpfs over that view, `.git` stays hidden, and the
  private index, built as above with the host's operational-state masks, is
  bound over `.brain-index/`, which the host creates first. Without those
  masks configured, such a turn refuses rather than build an index in a
  worker that sees the host. The private index is removed when the turn
  ends, and the autonomous bridge refuses masked paths as above.
- **Generated-text caches (maintainer, 2026-10-23, #2692: option A, then
  option B in #2725).** The committed caches of chunk contexts and asset
  descriptions hold text generated from every document, masked ones
  included. Option A file-masked the two root-level files, `.context-cache.jsonl`
  and `.asset-cache.jsonl`, in every denied turn. A loose file mask detaches
  when another namespace renames or unlinks the path, which is why the index
  moved into a directory; A was acceptable only while every concurrent turn
  was denied alike. Once allowed routes existed (#2695), an allowed turn could
  rename or recreate a cache under a denied turn's mask, so the caches moved
  into a masked directory, `.brain-cache/` (`contexts.jsonl`, `assets.jsonl`;
  [#2725](https://github.com/schlessera/brain-kit/issues/2725), option B):
  - *Retained like the index directory.* While the policy names provider
    folders, the retained topology (`retainedFolderRoots`) adds `.brain-cache`
    beside `.brain-index`, so every governed writer self-binds it read-write,
    shared gate plans carry it, native publication refuses to remove or
    replace it, and the host creates it before admission
    (`ensureRetainedDirectories`). Renaming or recreating a cache *inside* it
    detaches nothing mounted over it; renaming the directory itself fails in
    any retaining worker.
  - *Masked like a provider folder.* A turn that masks any provider folder,
    and the private index build, see `.brain-cache` as an empty read-only
    tmpfs (`providerMaskMounts`), and the governed live launcher checks before
    the payload starts that it shows an empty mount rather than the retained
    directory. One that is a link or not a directory refuses the launch. A
    turn allowed every provider folder keeps the real directory, as it keeps
    `.git` and the real index. A turn's data tree leaves `.brain-cache` out
    while a folder is masked.
  - *The transition.* No index run from 0.44.0 on writes the root-level
    names, and `brain sync pull` moves one an older clone's commits brought in
    within the same pull, so a hosted sync never publishes one. A clone can
    still hold them from before the move until an index run moves their lines
    into `.brain-cache/`.
    So each present root-level cache keeps option A's `/dev/null` file mask
    (`PROVIDER_CACHE_FILES`) on every turn under a provider rule, allowed ones
    included (#2695 ruling 3), and the private index build and data trees
    leave it out as before. The move only ever deletes such a file, which
    detaches a mask from a name that is gone, and a turn that sees a present
    one masked cannot rename or remove it: the mask is a mount point in its
    own namespace. A turn can create a missing root-level name like any other
    file; text it copies from what it may read is the copying limitation
    below, not a cache. A cache that is a link or has a
    second name refuses the launch rather than being followed. Reads union
    both locations, so no paid enrichment is regenerated, and ui-server starts
    an index run at boot when a root-level cache is present. The
    [integration contract](../integration-contract.md#generated-text-cache-directory-breaking-0440-2725)
    records the migration.
- **Backend-retained state (audit, 2026-10-23, #2692).** What a backend
  copies into a denied turn's worker, beyond the brain view:
  - Claude interactive and voice turns copy the brain project's whole
    auto-memory folder (`memory/`, shared by every session of the brain) and,
    when resuming, that session's own transcript
    (`settings.push`,
    `packages/ui-backend-claude/src/worker-state.ts:190-195`). Other
    sessions' transcripts are never copied; only their names are read, so a
    worker cannot export into them. The settings files copied with them
    (`settings.json`, `.claude.json` and, without host inference,
    `.credentials.json`) hold configuration the operator's own CLI wrote; a
    worker's changes to them are never saved, so no turn can write a
    document's text there.
  - Pi resumes that session's own entries
    (`readPiSession`,
    `packages/ui-backend-pi/src/worker-session.ts:75-81`), together with
    that session's fixed system-prompt append. Its stored native file
    observations are content hashes, not text. Pi has no memory folder; its
    worker receives only `settings.json` (with `auth.json` and `models.json`
    when no host relay holds the credential), never a context file from the
    agent directory.
  - Autonomous turns carry nothing: Claude's state is ephemeral, and Pi's
    restricted envelope copies no native state.
  - The handoff summary run sends the source chat's history to its
    provider with no proven recipient, so it is a third way saved history
    reaches a provider, owned by the server rather than a backend.

  While every route is denied, a denied turn cannot add masked text to any of
  these, because it cannot read the masked folders. Text written before the
  policy existed remains. A memory note that quoted a masked document reaches
  every later denied turn. A resumed session's history, which brain-kit never
  edits ([provider history](provider-history.md)), is re-sent to the provider.
- **Auto-memory and continuation of denied turns (maintainer, 2026-10-23 B,
  amended 2026-10-24 by continuation B and memory-write A, #2726).** A
  provider-denied turn is a hosted interactive or voice turn whose admitted
  masks hide at least one provider folder, whatever its recipient, proven or
  not.
  - **Auto-memory.** A denied Claude worker gets no saved project
    `memory/`, and no note it writes is saved, neither a new name nor a
    replacement of an existing one (`omitMemory`,
    `packages/ui-backend-claude/src/worker-state.ts:285-285`). Its notes stay
    in its tmpfs and are discarded with it, so no note can collide with a
    saved one and refuse the turn's transcript. The decision is taken from
    the host's actual masks (`sandbox.providerMasks.folders`), never from a
    policy hash or a model-supplied field. Saved memory stays byte-identical:
    omission never deletes or overwrites it. A turn without masked folders
    reads and saves memory as before.
  - **Continuation.** A denied turn may continue a conversation only when
    the host's lineage proves every folder it masks was masked from every
    contributing turn (`lineages`,
    `packages/ui-server/src/brain/governed-turn.ts:394-414`). The lineage is
    one row per conversation in the exposure record (`session_masked_lineage`,
    migration 064, `narrowMasked`,
    `packages/ui-server/src/brain/provider-exposure.ts:80-87`). It starts
    only for a genuinely fresh conversation whose first turn masked folders,
    or for a handoff from a conversation that has one, which starts from what
    its source kept masked. Every later admitted turn of it, on an allowed
    route or with no provider rule too, narrows the row in place to the folders
    that turn masked as well, by folder containment (`maskedInBoth`). The row
    never widens, so losing it loses the proof rather than reviving an older,
    wider set. A turn is admitted when each folder it masks lies inside one of
    the row's folders (`uncoveredFolders`). A conversation
    without a lineage, including one from before the policy, from a legacy
    server, or whose record was lost, refuses with
    `ProviderContinuationRefusedError` before its transcript is copied into a
    worker or a request is made. So does a handoff whose source has none,
    and a turn whose masks were widened. A refusal records nothing, so no
    history is stamped clean after the fact; an identical policy, a matching
    policy hash or safe-looking text is never proof. The row is written at
    admission, before the turn can read anything, in the server's own
    database, and an unreadable row refuses. A turn that fails later in
    admission, before any worker runs, has already narrowed it; that only
    refuses more. The existing exposure check (#2695)
    still refuses a turn whose recipient may not see what an earlier turn was
    shown.
  - **The handoff summary.** Drafting a handoff summary refuses when the
    policy has provider rules and the source chat's lineage does not cover
    every provider folder, before its history is read (`unprovenHistory`,
    `packages/ui-server/src/ws/handoff.ts:403-410`). The run has no proven
    recipient, so every provider folder is denied to it. A policy with a type
    selector always refuses: the type's folders follow the current taxonomy,
    which this check does not translate, and a remembered translation may be
    stale.
  - **What a user loses.** A conversation started before a provider rule,
    or on a route that could see a now-masked folder, cannot be continued by
    a denied turn; the refusal asks for a new conversation and leaves the
    saved one untouched. A denied Claude turn starts without the brain's
    auto-memory and adds nothing to it. Within an admitted conversation,
    provider history stays byte-identical and append-only: nothing is
    redacted, rewritten or added to it, and no refusal silently starts a
    replacement session.

  The lineage assumes every hosted turn passes this server's admission,
  which every interactive and voice turn does. A transcript changed outside
  brain-kit, for example by the operator running the native CLI against the
  saved session, is outside it; the operator can read every folder anyway.
- **The activity record and inbox items (audit and maintainer ruling,
  2026-10-23, #2698 option A).** Three bridge reads serve the server's own
  database rather than a brain path, so no path refusal applies to them.
  Source inspection finds these retained copies a masked document's text can
  reach:
  - `query_activity` (`runActivityQuery`,
    `packages/ui-server/src/activity/query.ts:25-186`): run failure reasons
    (`failureReason`, an error's message or a stderr tail), span outcome
    reasons and tool spans of a single run (`scope=run`), subagent transcript
    excerpts, notification intent titles (`scope=inbox`) and
    roadblock signatures (`scope=roadblocks`). `running` and `rollups`
    return labels and counts that may also name documents.
  - `inbox_list` and `inbox_get` (`inboxList`,
    `packages/ui-server/src/inbox/bridge-tools.ts:78-99`): each item's stored
    payload, titles, details and option labels, and its thread.

  None of these fields records which documents its text came from. A run from
  before a provider rule existed, or on an allowed route, can leave masked
  text in them, and a later denied turn would read it back. The ruling refuses
  all three tools whole for a turn with masked folders, in every scope and on
  a direct bridge call, before any record is read (`ProviderRecordsRefusedError`,
  the `provider_masked` refusal). The tools stay registered with the same
  names and schemas, so provider history is unchanged across turns; the
  refusal is decided from the turn's admitted masks, the same set as every
  other refusal. No record is filtered and no field is claimed safe or
  traced to its source. Such a turn loses the agent's diagnostics over
  earlier runs (failures, cost, roadblocks) and its inbox reads; the user
  still reads both in the app, and turns without masked folders keep them.
- **Autonomous origin threads (audit and maintainer ruling, 2026-10-24,
  #2741 option C).** #2698 left autonomous turns out. Their bridge still
  serves `inbox_list` and `inbox_get` when the exact roster allows them,
  scoped to the turn's origin thread (`inboxList: async`,
  `packages/ui-server/src/inbox/bridge-tools.ts:78-99`), and the dispatcher
  embeds the thread's text in the first message (`async function context`,
  `packages/ui-server/src/inbox/dispatcher.ts:163-185`). Source inspection
  finds these retained thread inputs:
  - the triggering arrival's staged title, text and text attachments, read
    from `.brain-ui/inbox/<staging id>/` (`stagedArrival`), which a governed
    worker can write after intake;
  - a follow-up's instruction, copied from the decision option a person chose,
    and the thread's latest non-triage checkpoint state (model-authored);
  - through the reads, every item's payload, title, detail and option labels
    (escalated decisions, notices), and the thread's state projection, which
    concatenates every checkpoint's state.

  The ruling: a turn with masked folders starts only when trusted host
  provenance shows every item and checkpoint of its origin thread compatible
  with those masks, checked once the masks are exact and before any thread
  text is read into the prompt (`admission = await admitOriginThread`,
  `packages/ui-server/src/inbox/autonomous-turn.ts:380`). The dispatcher's
  context is built afterwards, from the admission's arrival read and in the
  transaction that revalidates it, and both reads revalidate in their own
  transaction before building any payload (`function authorizeRead`,
  `packages/ui-server/src/inbox/bridge-tools.ts:68-72`). Host code records
  the evidence in `inbox_provenance`, in the transaction that writes the item
  or checkpoint, bound to a digest of its text (`export function
  recordInboxProvenance`, `packages/ui-server/src/inbox/provenance.ts:93-117`).
  Compatible evidence is exactly: a person's arrival through the
  authenticated share or queue route, outside any turn, also bound to a
  digest of the staged bytes intake read (`const evidence = author`,
  `packages/ui-server/src/inbox/intake.ts:178`); text the server composed
  from no brain content or model output (schedule instructions, cleanup and
  lifecycle notices); text an autonomous run wrote (escalations, yields)
  whose admitted masks hid every folder now masked; and, since #2816, an
  item a hosted conversation added through `inbox_add`, bound to its staged
  bytes the same way, whose born-masked lineage hid every folder now masked.
  That record takes the lineage's folders from the host's own row for the
  adding turn (`function turnLineage`,
  `packages/ui-server/src/inbox/provenance.ts:80-85`), which exists only
  while that turn was the last to start or narrow it, so it covers every
  turn of the conversation up to and including the one that wrote the text.
  The bridge names the turn it was built for; the model supplies only the
  text. Triage results count as
  server text: the server composes them from closed route and reason
  vocabularies. A copy (follow-ups, a retired decision's notice) carries its
  source's record. Intake digests the bytes it is about to publish, never a
  re-read of the published directory, which a governed worker could rewrite.
  Admission records the masks, policy hash and qualifying evidence on the
  run's budget reservation (`provider_admission`), which is where the run's
  own records take their hidden folders from
  (`export async function admitOriginThread`,
  `packages/ui-server/src/inbox/provenance.ts:160-191`).

  Everything else is refused, never assumed compatible: a legacy item or
  checkpoint with no record, an arrival a conversation added through
  `inbox_add` without a qualifying lineage (pre-policy, legacy, narrowed by
  an unmasked or allowed-route turn so it no longer covers the folders, or
  whose record is lost), text
  from a run that saw a folder now masked (including every run before the
  rule), a record whose digest no longer matches, rewritten staging bytes,
  and any read after the policy hash changed. A timestamp, the latest policy
  hash, the trigger role or a thread id grants nothing. The refusal is the
  `provider_masked` error `ProviderThreadRefusedError`, recorded as the run's
  failure reason; it names the thread, the masked folders and the unqualified
  records, never their text. The attempt fails into backoff and, once
  exhausted, dead-letters as any failed attempt: stored items and staging are
  kept, the work is not completed, rewritten or sent to another provider, and
  no sanitized history is invented. The refusal itself removes nothing.
  Afterwards the work follows the lifecycle of any failed work: it expires
  with its retention, and its dead-letter decision counts against the Actions
  cap, which can retire it and journal its staging cleanup. Legacy or unverifiable queued work may
  therefore be refused under a provider rule; compatibility is a proof
  obligation, not presumed from creation time. Tool names, schemas, rosters,
  principal and scope checks are unchanged, and turns without masked folders
  are unaffected. The scheduled task's approved definition is not thread
  history and keeps its own approval.


**Selectors that map onto folders (maintainer, 2026-10-23, #2694 option C).**
A type, glob or single-path selector is translated to whole-folder masks when
it maps exactly onto folders, and every selector that does not is still
refused by name. This keeps the live model: a folder mask is retained like a
literal `folder/**` root, so no peer can detach it. Per-file masks on the
strict checkpoint view (option B) and refusing every such selector (option A)
were rejected.

"Maps exactly" is defined as follows (`translateProviderTypes`,
`packages/ui-server/src/brain/governance-policy.ts:226-255`):

- **Paths.** `F/**` and `F/**/*` with a literal `F` map onto `F`; under
  Bun.Glob both match every file at any depth below `F`, hidden files
  included, and nothing else. Every other pattern selects part of a folder or
  files across folders, and a single path is a file, never a folder. They
  refuse, as does a `.git` or `.brain-index` folder, which a denied turn
  already sees hidden or private and the launcher cannot mask.
- **Types.** A type maps onto its effective `match` prefixes (default `[dir]`)
  when it is defined and is not the inbox type, has at least one prefix, each
  prefix is a literal folder outside `.git` and `.brain-index`, and no other
  type's prefix equals or lies inside one of them. Inside those folders, longest-prefix inference then gives no
  other type. The inbox type also covers every path outside all prefixes, and
  a nested type's territory would be hidden with it, so both refuse. A type
  that only an ancestor folder shares (`me/` for one type, `me/identity/` for
  the selected one) still maps, because the longer prefix wins there.
- **Frontmatter.** A Markdown document declares its own type, and the indexer
  stores that value whatever its path. The taxonomy alone therefore does not
  bound a type. Admission also reads the turn's immutable view, data only, for
  `.md` files outside the masked folders whose frontmatter declares the type
  (`strayTypedDocuments`, `packages/ui-server/src/brain/provider-types.ts:214-286`).
  It counts hidden and excluded folders, `node_modules` and uppercase `.MD`,
  and skips only `.git` and `.brain-index/`. A `.md` symbolic link counts as
  the file it resolves to, as the indexer reads it, unless that file is in a
  masked folder of the view or the live brain; a link to a folder outside both
  is not followed and refuses as unverifiable. Any such document refuses the
  type, naming the files. Each file is read through one nonblocking
  descriptor checked to be a regular file, so a target swapped for a FIFO
  cannot block the host. A document of another type inside the
  folders is hidden with them, which loses data but leaks nothing.

The taxonomy is code in `brain.config.ts` and its modules, so the host does
not load it. The brain's own CLI reports it (`brain config check --json`)
from a credential-free strict worker on the startup view with the literal
folders masked (`readProviderTaxonomy`,
`packages/ui-server/src/brain/provider-types.ts:161-199`). That worker sees
selected documents outside the literal folders, so it writes into a throwaway
directory that is deleted before the private index is created. Its answer is
parsed as untrusted data: a malformed or oversized answer refuses every type
selector, and whatever it claims, a Markdown document of the type outside the
resulting folders refuses the turn. Assets are the exception. An asset's type
is its path's type under the same configuration, so the reported folders
decide which assets are hidden. That trusts the code the configuration runs.
`brain.config.ts` and `node_modules` are protected (tier B), but local
modules, helper files the configuration imports and the `scripts/brain-cli.ts`
fallback were not: a turn that rewrote them could make a later admission's
taxonomy misreport, and so leave that type's assets outside the masks. The
next ruling closes that.

**The taxonomy runs only protected code (maintainer, 2026-10-24, #2699
option B).** Type translation is refused, naming the brain's configuration
and the reason, unless protection of its complete executable load set is
established; the resulting restriction of previously accepted configurations
is approved. A partial list of protected entry files was ruled insufficient,
and so was trusting the worker's own account of what it loaded, since code
that runs in it can rewrite that account. The load set is therefore not
computed. It is enforced by what the worker can see: the brain path is an
empty tmpfs with only the policy's protected paths bound back read-only
(`WorkerProviderMasks.visible`; `if (masks.visible)`,
`packages/ui-sdk/src/server/worker-protection.ts:406-438`). An import, a
local module, a `tsconfig.json` alias or a data file outside them is simply
absent, so the configuration loads only from what no governed turn can
change, or does not load, and its own error, which names the file, becomes
every type's refusal. Two cases are judged on the host first, by name
(`taxonomyProtection`,
`packages/ui-server/src/brain/provider-types.ts:93-143`): a policy that
releases a tier B name the load reads (`brain.config.ts`,
`brain.config.json`, `package.json`, `bun.lock`, `node_modules`), and a CLI
that is a brain file outside the protected paths, such as the
`scripts/brain-cli.ts` fallback. Each protected path and every folder on the
way to it must be neither a link, which bubblewrap would follow in a bind's
source, nor a hardlinked file. Hosted and autonomous admission share
`translateProviderTypesInView`, so both refuse before any worker reaches a
provider. An owner keeps translation by adding the files to the policy's
`protect` list, which also makes them read-only to governed turns.

Hiding what is not protected settles code but not data: a protected
configuration that reads or probes an unprotected file loads either way and
can report another taxonomy without it. The taxonomy is therefore read twice
on the same checkpoint, once with only the protected paths and once with the
whole view, and every type refuses unless both agree; only the protected read
is used. The whole-view read can run code a turn wrote, which can make the two
agree when they would not, so the check is not proof that the configuration
reads nothing else. It refuses every configuration whose answer honestly
depends on other files. What it cannot refuse, a configuration that optionally
imports turn-writable code which then hides the difference, still gets masks
from the protected files alone: nothing a turn can write chooses them. Where
such a configuration makes a type's territory depend on files a turn can
change, a turn can already change that territory through those files, by the
owner's own definition. `.brain/` and `.brain-ui/`, which the server writes for
turns (areas, inbox staging), are never shown, even when protected. Three more
host checks follow from a review of the first
cut. A protected name that does not exist is not mounted in a governed worker,
so a turn can create it, and its end quarantines it; until then it is no proof
of the owner, so the view is compared with the start manifest of every
governed turn open or ended since admission began (`appearedInView`,
`packages/ui-server/src/brain/governed-manifest.ts:220-241`). A brain path
whose canonical path differs (a link; a trailing slash is not a difference)
refuses, because the worker's runtime read paths can restore the live brain
under its real name, outside the empty brain path.
And every CLI argument naming a brain file is judged however it is spelled.

Protection is judged against the policy at admission. A file that an earlier
policy left writable keeps what a turn wrote to it then; the supported-input
contract tells owners to review a file before protecting it. Code outside the
brain, which no turn writes, still loads. The relative `bun
scripts/brain-cli.ts` fallback cannot launch in a masked worker at all (the
launcher requires an absolute executable), so a protected fallback refuses
too until that is fixed separately (#2865). Host writers that a turn drives
outside its worker, inbox staging and an autonomous turn's exactly approved
application, refuse the policy's protected paths as the application route
does (2026-10-25 ruling, #2876; "Every host writer a turn drives" under
[The policy file](#the-policy-file)).
Markdown documents of the type stay covered by the frontmatter check. Closing
the asset gap needs the configuration's whole load set protected, which
[#2699](https://github.com/schlessera/brain-kit/issues/2699) tracks.
One matched set (`providerMaskedFolders`) then feeds retention, the masks,
the private index and the server-tool refusals (#2690; #2691 for autonomous turns).
A folder inside another selected folder, such as `me/sub/**` beside `me/**`
or a type folder below a literal one, is dropped from that set and from the
literal folders the taxonomy worker masks (2026-10-23,
[#2718](https://github.com/schlessera/brain-kit/issues/2718)). The outer
mask's empty read-only tmpfs already hides it, and bubblewrap cannot create a
second mount point inside that tmpfs, so keeping it failed every launch.
Everything that consumes the set treats a folder as covering everything below
it, so the hardlink scan and the refusals still count the nested folder's
files as masked.

The writer gate plans retention when a writer is admitted, before any
taxonomy is read. It reuses the folders the last admission translated for the
same policy hash, so a writer admitted between turns, such as the post-turn
index refresh or a cron job, retains them and the next turn's peer check
passes. Admission records that translation in the UI database, one row per
canonical brain holding the exact policy hash and its folders, so it reaches
the cron runner's process and survives a restart (#2836;
`function recordedTypeFolders`, `packages/ui-server/src/brain/writer-gate.ts:234-246`).
The host never translates it itself: only admission does, under its worker
boundary. A missing, unreadable or other-hash record plans no type folder, and
a stale one only retains an extra folder. Admission still refuses a peer
lacking what it actually masks. Until the first turn under a new policy hash
has translated it, writers plan without its type folders, and that turn waits
for them as above.

When admission refreshes the startup view before the turn starts (a strict
turn whose writable roots appeared after the first checkpoint), it reads the
taxonomy and checks frontmatter again on the newer view. It refuses if a type
no longer maps, or the folder set changed from the one retention planned.

**Limitation.** The frontmatter check covers the brain as admission sees it.
A document created or retyped to a selected type outside its folders during a
turn, by that turn or a peer, stays readable to the running turn. The next
admission refuses until it is moved or retyped. Hardlinks are not followed
either: a hardlink to a masked document under a name other than `.md` is not
found by the frontmatter check; the hardlink check below covers it for every
masked folder.

**Hardlinks out of masked folders (2026-10-23, #2700).** A folder mask hides
names, not inodes: a regular file outside the masks that shares a masked
file's device and inode gives the turn the masked bytes. Admission now looks
for such names on every tree the turn reads. That is the final checkpoint,
which the private index is built from and a strict worker runs on, plus the
live brain for a governed worker. It refuses through
`ProviderPolicyRefusedError`, naming up to three outside names with the masked
file each aliases and counting the rest (`providerHardlinks`,
`packages/ui-server/src/brain/provider-hardlinks.ts:39-120`). It uses the same
`providerMaskedFolders` set as the masks. In practice the leak is on the
checkpoint: a governed turn already falls back to strict when a retained
folder holds any multiply linked file (`checkTree`), and a Btrfs checkpoint
keeps the link.

The check reads metadata only. It keeps names as raw bytes, so a name that is
not valid UTF-8 is still inspected, and it `lstat`s every entry instead of
trusting the directory-entry type. It walks each directory inside the masked
folders once by identity, so a mask reached twice through a symlinked parent
counts no name twice. It keeps the multiply linked files whose link count
exceeds the names found inside. If there are none, which is the usual case, it stops
there. Otherwise it walks the rest of the brain once and stops when every
extra name is found. Its cost is bounded by the brain's file count, like the
frontmatter check. Symbolic links are neither followed nor counted, since
the worker resolves them in its own namespace, where the target is masked.
Only the root `.git` (hidden) and `.brain-index` (the private index) are
skipped. Hidden folders, `node_modules`, and nested `.git` folders still
count.

**Limitation.** Like the frontmatter check, this covers the trees as the
check sees them. The strict checkpoint is immutable, so the gap is the live
brain of a governed turn. A peer that hardlinks a masked file outside the
masks after the check, whether still during admission or while the turn runs,
exposes it to that turn until the turn ends; the next admission refuses.
Launch qualification rechecks folder identities, not link counts. The running
turn cannot create such a link itself, because it cannot name the masked file.
Nested masks (`me` and `me/x`) reach it as `me` alone (#2718, above), and
the walk of `me` covers `me/x`.

**Allowed recipients (maintainer, 2026-10-23, #2695).** #1665 put every
governed and strict Claude and pi turn on managed native storage on a host
inference relay that forwards to one server-selected upstream. That upstream
is the turn's recipient. The maintainer ruled three things on #2695:

1. **Origin to policy name.** Only the exact origin of that upstream names a
   recipient. A fixed table names the vendors' own API origins, pi providers
   included (`https://chatgpt.com`, pi's `openai-codex`, is `openai`). The
   server variable `BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS`
   (`name=origin[,origin];...`) lets an operator name a trusted gateway; it
   cannot rename a built-in origin, and a malformed entry refuses the boot.
   Every other origin is unknown and denied every folder: a custom `baseUrl`
   or `ANTHROPIC_BASE_URL`, an origin listed only in
   `BRAIN_UI_CLAUDE_OAUTH_ORIGINS` or `BRAIN_UI_PI_CREDENTIAL_ORIGINS` (they
   authorize a credential, not data), routers, and multi-vendor clouds such as
   Bedrock and Vertex unless an operator names them (`export function
   providerRecipient`, `packages/ui-server/src/brain/provider-recipients.ts:98-106`).
2. **History, option A.** A conversation's provider history keeps what its
   turns read, so the server records, per conversation, which recipient each
   turn showed which provider folders. A later turn whose recipient the
   current policy does not allow those folders is refused by name with
   `ProviderRecipientRefusedError`. That covers a pin that fell back to the
   default profile, a changed route, a handoff and a pi model change.
3. **Other exits, option a.** G2 governs the inference recipient only. A
   turn's tool egress and the `brain` CLI's own provider calls (#1673) are
   egress-policy territory (G5). The generated-text caches stay masked on
   every turn under a provider rule, allowed ones included, until #2725 moves
   them into a masked directory. Since #2725, `.brain-cache/` is masked on
   every turn that masks a folder, and root-level caches from an earlier
   release keep their file masks on every turn under a provider rule.

The backend supplies the origin before admission through the optional
`AgentBackend.inferenceOrigin`, resolved as its turn runner resolves its relay:
Claude from the profile's route, pi from the profile's declared model or a
resumed session's last model over its `models.json` entry. Admission names the
recipient only when it can record what the turn is shown (`const recipient =`,
`packages/ui-server/src/brain/governed-turn.ts:348-351`). A turn whose startup
view is not on managed native storage, where the relay runs, is refused before
this (#3314). The turn's relay is
then held to that origin: it refuses to start toward any other
(`if (options.recipientOrigin`, `packages/ui-sdk/src/server/inference-relay.ts:103-105`),
pi refuses a changed endpoint before its credential is read, and a turn that
has a recipient but no relay refuses to start. A model change inside a turn
cannot leave the one relay socket the worker has.

Matching rules intersect their allowlists, so the masked set is the folders of
every rule that does not allow the recipient. Only outermost provider folders
are retained (#2718), and a mask nested inside a visible folder would detach
when a peer renames that folder, so a denied folder inside another provider
folder masks the outer folder whole: a policy allowing `me/**` but denying
`me/letters/**` hides all of `me/` from that recipient, which loses data but
leaks nothing (`export function providerDeniedFolders`,
`packages/ui-server/src/brain/governance-policy.ts:283-297`). An unproven
recipient is allowed nothing, which is the denied-turn set above. A turn
allowed every folder gets no folder masks, `.git`, the real
`.brain-index/` and the real `.brain-cache/` (#2725). Its `providerMasks` stays present with no folders and no
private index, so whatever every provider-rule turn hides regardless of
recipient still applies. A turn allowed some folders masks the rest; `.git`
stays hidden, because history holds every folder, and its private index is
built from that partial view. One set again feeds retention checks, the
hardlink scan, the private index and the server-tool refusals of #2690, which
read the turn's `providerMasks.folders`. A refusal names a rule that denies the turn's recipient,
which for an outer folder masked through a denied nested one is that nested
rule. Autonomous turns (#2691) have no relay-named recipient, so they keep
every mask.

Admission records the turn's provider folders and the ones still hidden from
it before the worker starts, in `session_provider_exposure`. A new
conversation is named after admission, so its rows carry the turn until the
session id binds them. A turn conflicts with an earlier record when a folder
it would mask overlaps a folder that record showed, and that folder was not
itself hidden then (`export function exposureConflicts`,
`packages/ui-server/src/brain/governance-policy.ts:341-359`). A handoff's first
turn is judged against its source's records and copies them into the new
conversation. The handoff summary is drafted on the source's autonomous
route, which has no proven recipient, so a conversation with any record gets
no drafted summary. A user who writes one by hand is copying text, which path
matching never promised to trace.

**Limitation.** A record covers folders under a provider rule when the turn
ran. Content a turn read before a rule selected its folder is not tracked, and
neither is text a turn copied into an unselected document. Host-side helpers
that read a user's own messages, such as pill labels and titles, are not
inference over brain content and are not judged.

Still open under #1668: state written before a policy existed (#2726). What
the activity record and inbox items retain is settled for hosted turns (#2698)
and autonomous origin threads (#2741). Each restricted turn also pays one
keyword index build at admission.

**Indexing.** The same rule feeds [embedding eligibility](embedding-eligibility.md):
a path that may not reach the configured embeddings provider keeps keyword
search and gets no vectors.

### Worker identity (G2)

> **2026-10-15 — Architecture and recovery amendment.** The argv-only helper,
> direct mount access and maintenance-reader descriptions below are the earlier
> design, not delivered cross-uid behavior. The [external broker amendment](#external-worker-broker-and-best-effort-recovery--2026-10-15)
> records the selected October 14 architecture and October 15 E ruling. It
> supersedes those mechanisms and absolute recovery/reclamation implications,
> while retaining the identity controls, optional-host behavior and budgets.

The maintainer [ruled on #1638](https://github.com/schlessera/brain-kit/issues/1638)
on 2026-10-11 that a worker uid separate from the server's uid is the
`governed` profile's identity model, under G2.

**Why a separate uid.** Today a worker runs as the server's kernel uid
([agent workers](../hosting/agent-workers.md#running-the-server-as-root)).
Once the brain is writable, any code the agent runs has the server's file
authority over the read-only host root. That includes the server's database,
its Claude and pi credentials, and its environment files. The masks in this
record cover only the paths they name:

- the runtime HOME choice (Claude's empty read-only home, pi's read-only host home);
- the runtime and home-directory masks;
- the `.env*` mask.

A separate uid denies access by ownership, including paths nobody thought to
list.

**Where the switch happens.** Neither the worker nor the exec wrapper can make
it. The exec wrapper runs inside the worker
(`export function createWorkerSpawn`, `packages/ui-backend-claude/src/worker-spawn.ts:96`).
An unprivileged user namespace cannot change its outside uid, and bubblewrap
cannot either. The uid therefore changes *before* `bwrap` starts, through a
helper the host provides:

- a setuid helper in a container;
- or a uid launcher on a bare host.

**What the kit and the template each own.**

- **brain-kit owns the launcher seam** (#1677). An optional host-supplied
  identity helper sits in front of `bwrap`. It follows the exec wrapper's
  rules (`export const EXEC_WRAPPER_ENV`, `packages/ui-sdk/src/server/exec-wrapper.ts:42`):
  an absolute path in argv position 0, and the worker as its own process
  group. `kill(2)` across uids returns `EPERM`, so every signal goes through
  the kill helper. The helper's protocol
  (`<killer> <pgid> <TERM|KILL|INT>`, `packages/ui-sdk/src/server/exec-wrapper.ts:56`)
  gains `STOP` and `CONT`. A scope cap without a delegated cgroup stops and
  resumes the worker through them (see "Scope caps"). Signalling the process
  group is not enough. `bwrap --new-session` puts the payload in a session and
  group of its own. The pid the launcher holds is bubblewrap's outer
  supervisor, which stays in the server's PID namespace.

  So the launcher reads the sandbox child's pid from bubblewrap's
  `--json-status-fd`. It checks that this pid is a descendant of the
  supervisor, in a PID namespace other than the server's. For `STOP` and
  `CONT`, the helper gets that child pid and signals the whole process tree
  rooted at it. It walks parent links in `/proc`, so processes in nested PID
  namespaces are covered too. It repeats the walk until a pass finds no
  process it has not already stopped, which catches anything forked during
  the pass.
- **The hosting template owns the packaging.** That means the two fixed uids,
  the setuid identity helper, the kill helper with `STOP` and `CONT`, the
  ownership map, the volume migration and the container proof. Its `docs/decisions/container-privilege.md`
  already designs a `brain` server uid, an `agent` uid in group `brain`, and
  `/data/db` at `0700`. That record predates the bubblewrap worker and is being
  reassessed:
  - the helper now wraps the one `bwrap` launch, not each agent subprocess;
  - its rule that the CLI runs as `agent` is already met by this record's
    maintenance workers.

**Shared objects the kit creates.** The two uids share the brain, scratch,
workspaces, turn temp, runtime state and the relay sockets through a common
group, with setgid directories. Setgid sets only the group, though, and the kit
creates its per-turn objects with private modes today. Runtime state
(`export function createClaudeWorkerState`, `packages/ui-backend-claude/src/worker-state.ts:136`)
and the inference relay
(`export function startInferenceRelay`, `packages/ui-sdk/src/server/inference-relay.ts:95`)
both use `0700` directories and `0600` files or sockets. With a helper configured,
the kit therefore creates these with explicit group ownership and group modes:

- runtime state and turn temp: `0770` directories and `0660` files;
- relay and ordinary egress proxy directories: `0750`;
- relay and proxy sockets: `0660`.

The restricted relay consumer validates the concrete directory and `relay.sock`
before mounting them: both belong to the server, helper mode uses its primary
GID and exact `0750`/`0660` modes, and no-helper mode retains exact
`0700`/`0600`. Missing endpoints, aliases, non-sockets, foreign ownership and
wider modes refuse before payload execution
(`function restrictedMounts`, `packages/ui-sdk/src/server/worker-launcher.ts:462-517`).
This compatibility check does not change default autonomous admission or add
another route.

The launcher's FIFOs stay as they are: already-open, unlinked descriptors with
no path to share.

**Files the worker makes private.** The worker owns what it creates and can
`chmod` a file to `0600` or a directory to `0700`. Setgid and the umask cannot
prevent that. So when the server's descriptor-anchored read for the journal,
promotion or runtime-state persistence gets `EACCES`, it does not give up. It
reads those bytes through an uncredentialed maintenance worker that runs under
the worker uid and streams the raw bytes back. That worker evaluates nothing,
so the rule that the journal runs no git and imports no repository code still
holds.

A file that stays unreadable is journaled by name and size only and is not
revertible. It is recorded as a governance event and as a roadblock.

Concrete Git input preparation follows the same identity boundary. Its fixed
first-party collector runs against the retained read-only startup checkpoint,
not the writable output. It collects only Git configuration, repository hook
names and nested `.gitattributes` bytes. Private modes remain private to the
server; a worker-owned `0700` directory or `0600` file needs no permission
rewrite. The collector imports no brain code, gains no network, and cannot
select a new input root. The host binds its root receipt to the retained
checkpoint and revalidates the original view, command and output identity
before consuming it (`privateGitSources`,
`packages/ui-server/src/brain/maintenance-git.ts:69-175`).

Attribute bytes round-trip UTF-8 exactly; aliases, unsupported types, unreadable
inputs and bound/depth/entry overflow refuse instead of inventing absent
policy. A configured hook path outside the brain is never enumerated. Git's
actual configuration query keeps the same host-resolved runtime and cleared
worker environment; the existing adapter supplies the immutable hooks and
attributes to later Git consumers. Credentialed and no-helper preparation keep
their existing paths (`collectMaintenanceGitSources`,
`packages/ui-server/src/brain/maintenance-git-source.ts:144-383`).

The attributes freeze writes the empty tree and every `.gitattributes` blob
and tree in one launch of a fixed first-party program, without network and
under the credential policy, frozen adapter and owned stage of the command it
prepares. Each launch
re-prepares that adapter input, so freezing one object per launch multiplied a
maintenance run's preparation several times over. The single launch's deadline
is the sum of the per-object launches it replaced (`Work-tree attribute bytes come`,
`packages/ui-server/src/brain/maintenance-git.ts:285-326`;
[#2622](https://github.com/schlessera/brain-kit/issues/2622)).

**Server-owned strict output — 2026-10-22.** A strict worker can publish a
private directory into its scratch area. Native publication installs those
nodes under the server's identity and keeps their `0700`/`0600` modes, so the
worker-identity collector above cannot search them. The maintainer selected
option A in [#2364](https://github.com/schlessera/brain-kit/issues/2364):
ordinary maintenance must still work over that persistent output, through one
narrowly bounded trusted read, without widening modes, changing publication
ownership or giving the maintenance helper server authority.

The boundary follows ownership: each identity reads only what it owns. The
worker collector does not enter a directory its identity cannot search. It
records the directory's path and the exact metadata it observed
(device, inode, mode, link count, size and times), and only permission denial
withholds; every other failure still refuses. The server then reads only
those withheld directories, under its own identity, from the same retained
checkpoint root (`collectOwnedGitAttributes`,
`packages/ui-server/src/brain/maintenance-git-source.ts:467-603`):

- The root must be the checkpoint whose identity the worker receipt is bound
  to. Each withheld path is walked by descriptor, without following aliases
  and without leaving the checkpoint's device, and must still name the exact
  node the worker observed.
- The server opens a withheld directory, a directory below it or an
  attributes file only when the server owns it. A worker-owned, root-owned or
  other foreign node refuses, even when its group would let the server read
  it.
- It reads nested `.gitattributes` bytes and nothing else, with the same
  rules as the worker: regular single-link files, exact UTF-8, and the shared
  byte, entry and depth bounds. `.git` and `node_modules` are skipped, and the
  receipt parser refuses withheld paths that escape, nest, name `.git` or
  carry malformed identities.
- Nothing is executed and no repository code is imported. The freeze
  revalidates the original view, command and output identity after the read.

The worker receipt therefore names only directories; it cannot choose a root,
an identity, a file or an operation. A forged receipt can at most select
attributes files the server already owns inside the checkpoint. A worker's own
private inputs keep their worker-identity path, and an unreadable, aliased,
foreign or replaced input still refuses the whole preparation with a bounded
`maintenance Git owner input refused` diagnostic. The default native identity
proof keeps the strict publication in place and indexes over it, with a
foreign worker-owned directory and a private alias to a server secret as its
refusal controls.


**Verification from inside a real worker.** The probe checks:

- the outside uid is not the server's and is not 0;
- **the negative control:** a sentinel the server creates at boot, `0600` in
  a `0700` directory beside its database and outside every mask, refuses to
  open. Opening a masked path proves nothing: a masked directory opens empty,
  and a hidden one is not proof of ownership;
- **the positive controls:** the worker can write scratch and turn temp, read
  and write its runtime state, and connect to the relay socket. The brain
  check depends on the profile: a write succeeds under `governed` and is
  refused under `strict`.

If any check fails, `governed` and `strict` are refused, with a named
host-status reason. The mutation proof makes both the sentinel's directory
(`0750`) and the file (`0640`) reachable by the group. The worker's open then
succeeds, and the probe must refuse. Nothing private to the server is
group-readable.

**Without a helper,** `governed` still runs. A laptop or a single-user server
keeps working, with the masks as the only protection. The launcher also masks
the configured database directory explicitly. The host status and the
capabilities note say that the worker shares the server's uid.

**Overlap with the other G2 controls.** The brain's `.env*` files sit in the
group-shared tree, so a separate uid does not hide them; the mask stays
(#1666). With a helper configured, a root-run server's worker is never uid 0,
which removes the root read and socket authority that #1638 describes for
those hosts.

### External worker broker and best-effort recovery — 2026-10-15

The maintainer selected this architecture in
[#1677](https://github.com/schlessera/brain-kit/issues/1677) on October 14 and
qualified its guarantees with **option E, practical safeguards with explicit
limits**, on October 15. [#1894](https://github.com/schlessera/brain-kit/issues/1894)
records these amendments. These are approved design requirements; recording
this decision does not implement the broker or establish integrated proof.

**Why an argv-only switch is insufficient.** The cross-uid control in #1677
used a non-root server uid, a different nonzero worker uid and a shared group.
An ordinary group-shared directory was accessible, but the worker's private
mount and namespace links through `/proc/<pid>` were denied. Changing the
private directory to `0770` did not remove that process-access barrier. The
current launcher opens mounts directly (`function openPrivateState`,
`packages/ui-sdk/src/server/worker-launcher.ts:2410-2465`;
`function* openPrivateTurnTempSteps`,
`packages/ui-sdk/src/server/worker-launcher.ts:1226-1252`) before population and
start-gate release (`function* launchAgentWorkerSteps`,
`packages/ui-sdk/src/server/worker-launcher.ts:2553-2697`). Group modes and a uid
switch alone therefore cannot implement the selected cross-uid lifecycle.

**Authority and launch.** One trusted external supervisor owns each worker
launch and stays outside the agent sandbox. It is long-lived and unprivileged;
short-lived privileged helpers perform only that launch's authorized uid
switch, private-mount acquisition, identity/ancestry/namespace verification and
worker-tree signalling. The server remains non-root and neither it nor the
supervisor retains broad process-inspection authority.

Each helper operation authenticates the original server-owned launch, protects
against PID reuse and uses trusted bootstrap/status evidence. Caller uid alone
is insufficient. Reject unrelated or reused pids, arbitrary host paths,
repository-selected helper executables, shell prefixes and general privileged
commands. Missing, malformed or spoofed status, wrong uid/namespace and
substituted mounts fail closed; no same-uid fallback is permitted when the
helper is configured.

Before the start gate opens, verify each required mount's identity, type and
exact allowance, retain only its authorized directory handles, and populate
bounded starting state. Setup failure terminates the unstarted worker and
cleans up partial handles and reservations. The server retains mount access
for space observation, post-exit persistence and promotion. Existing private
kernel-bounded tmpfs mounts, per-worker allowances and aggregate admission
budgets remain; this ruling approves neither a storage redesign nor new quota
modes or capacity. Native-stage authority and output validation remain binding
under [native brain storage](native-brain-storage.md).

Trusted control channels, transferred mount handles, launch authorization and
helper privileges never reach the agent payload or its descendants. Descriptor
transfer in the trusted broker must preserve the payload's existing descriptor
filter (`// Close every non-protocol descriptor explicitly.`,
`packages/ui-sdk/src/server/worker-entry.ts:66-68`). Shared brain/scratch/workspace
ownership and the specified group modes remain required, but do not substitute
for verified mount access or private-file recovery.

**Private files.** A retained mount handle does not bypass a worker-created
`0600` file or `0700` directory. A fixed trusted raw-byte reader runs under the
worker uid, without provider credentials, repository imports or evaluation.
The supervisor supplies only authorized retained handles, including after the
original worker exits. Reads remain descriptor-anchored, path/alias constrained,
regular-file checked and byte bounded. An unreadable file remains name/size-only,
not revertible, with the governance event and roadblock. Privileged helpers do
not open arbitrary individual private files or stream their bytes as root.

**Termination and recovery.** Supervisor death or loss of authenticated control
terminates the verified worker tree and reports a named supervision failure.
The termination mechanism must remain authorized and effective after the
supervisor has died. Cancellation and server death cover owned descendants,
including nested PID namespaces. Keep TERM/KILL/INT semantics and the verified
worker-tree STOP/CONT extension; incomplete signalling cannot yield a false
stopped, resumed or terminated receipt. No replacement supervisor, automatic
replay or continued unsupervised execution is selected.

Recovery begins only after verified owned-tree termination and completion of
the implemented owned-I/O cleanup. It is **best-effort recovery of observed
bytes**, not an atomic snapshot of mutable runtime state or temporary output.
Never persist or promote while a known owned-tree writer survives. Lost handles,
unreadable files, incomplete recovery and uncertain cleanup remain explicit;
recovery cannot turn supervision failure into a successful turn.

The #1677 counterexample transferred a writable private-tmpfs descriptor through
an abstract Unix socket to a cooperating process outside the origin tree. That
recipient could still write after origin exit and an empty origin cgroup. It
was a narrow disposable-kernel/bubblewrap experiment, not integrated broker
qualification or proof of a journal exploit. External handles, mappings or
outstanding operations can outlive the supervised tree, mutate a source or
delay physical reclamation. A stable completed copy need not represent an
atomic source capture; empty cgroups and closed server handles do not prove
global object quiescence or reclaimed memory.

Keep configured bounds and account for known retained/recovery resources until
owned handles and storage are released, exactly once on every exit. State the
remaining external-reference accounting limitation explicitly; do not claim
strict host-wide reclamation. Address the demonstrated handoff path and obvious
reachable defects with proportionate implementation review and targeted runtime
controls. Option E does not require universal capability confinement, full tenant
isolation, a new UID/IPC/LSM policy or exhaustive proof of every OS channel. It
does not waive a detected failure or an existing guard.

**Ownership and proof.** brain-kit owns protocol framing, launcher/status and
budget integration, the fixed reader integration and fixture-based qualification.
[brain-hosting-template #18](https://github.com/schlessera/brain-hosting-template/issues/18)
owns production helper binaries/build/install, supervisor packaging, fixed
users/groups, ownership, migration and container proof. No production setuid
binary is built or shipped in brain-kit. Template packaging is downstream of
#1677, not a reverse implementation prerequisite.

Integrated qualification must run actual launch/populate/space/persist/promote
with a genuinely non-root server and a different real nonzero worker uid.
Retain the unmasked private-server sentinel and original positive controls,
strict/governed brain behavior, no-helper database mask/disclosure and no-cgroup
nested-PID freeze/resume proof. Exercise post-exit private-file reads with byte
limits, malformed authorization/status/descriptor/mount controls, supervisor
kill/control disconnect, server death, cancellation during setup/copy-out and
cleanup/accounting. Keep focused failing-first/restored mutations for the uid,
sentinel, database mask, authorization, descriptor filtering, owned-writer
recovery and supervision-loss controls. Test each guard at the boundary it
protects, accounting for redundant defenses. Do not claim universal confinement
from those receipts or substitute predicate-only tests for the runtime.

**Why not the alternatives.** A host-wide privileged daemon would introduce
shared authority and lifetime beyond one launch. A privileged long-lived
supervisor or broad server ptrace/root access would retain authority that the
short-lived helpers are intended to contain. An in-sandbox keeper shares the
agent's attack surface and cannot supply independent supervision. Privileged
private-file recovery conflicts with the selected uncredentialed worker-uid
reader. Freeze-and-replacement recovery could continue a turn after its trusted
supervision was lost; the selected policy instead fails and terminates it.
Unbounded shared storage, Btrfs/qgroup redesign and universal cross-worker
confinement do not follow from this ruling. The existing optional no-helper,
same-uid mask-only mode remains available with truthful host-status disclosure.

### Awaited broker cleanup after launch — 2026-10-24

The maintainer selected **option A** on
[#2854](https://github.com/schlessera/brain-kit/issues/2854): both backends
explicitly await a separate-UID worker's handle cleanup, behind one shared
single-flight broker close. It extends the cleanup rule above to the closes
that run after an asynchronous launch has returned.

- **Confirmed means awaited.** A runtime-state or turn-temp handle's awaited
  close (`closeAsync`) resolves only once the broker's asynchronous control
  steps have confirmed cleanup. The backend awaits it before it releases the
  turn's storage reservation, authority or accounting. Scheduling a close is
  not success. An unconfirmed close rejects, keeps ownership charged and can be
  retried. The synchronous throw remains only for synchronous launches.
- **One close, once.** The launcher counts handle references and keeps one
  broker close in flight, whoever asks: the last handle, a zero-handle exit or
  a failed supervision. Concurrent or repeated closes share it; references and
  descriptors are released once; a failed confirmation can be retried without
  releasing a reference again. Releasing a handle that is not the last waits
  for nothing.
- **Exit settlement stays separate.** A worker's exit never waits for a handle
  still held, because the backends release their handles only after the exit.
  An exit holding no handle settles after the broker close, and its refusal is
  the exit's. A failed supervision is terminated before the close, and an
  unconfirmed close refuses that exit. Cleanup failures reach the lifecycle
  owner instead of being dropped after the exit has settled.

Termination and the signal requests stay synchronous; this ruling does not
cover them.

### A refused end-of-turn cleanup has a retry owner — 2026-10-25

The maintainer selected [option 1 on #2871](https://github.com/schlessera/brain-kit/issues/2871):
a bounded, server-owned reconciliation owner takes over a Claude turn's
end-of-turn cleanup that the awaited close above could not confirm.

- **The turn still fails.** The refusal is the turn's, as before; the
  reconciler only takes ownership of the retryable close and the reservation.
- **Capped backoff without giving up (revised by #3815).** Both backends
  retain a retry owner, including Pi initialization and post-launch callback
  failures. After the
  foreground retry count, the owner continues at the capped delay. Activity
  records the cause, charged allowances and later confirmation.
- **Release once, only on confirmation.** The reservation is released exactly
  once, after a retry resolves. An unconfirmed close never releases it.
- **Shutdown releases nothing and waits for nothing.** It cancels pending
  retries, does not wait for a close in flight, and reports what is still
  held. The process's one reconciler stops when the process exits; its timers
  never hold the process open.

The owner is the reconciler
(`export function createCleanupReconciler`, `packages/ui-sdk/src/server/cleanup-reconciler.ts:75-196`), and the turn
hands its refusal over where it awaits the close
(`const close = async`, `packages/ui-backend-claude/src/worker-spawn.ts:282-293`).
Pi supervision and post-launch callback failures use the same owner. A failed
SDK launch whose cleanup is unconfirmed exposes its original retryable close
to the backend, which transfers it and the reservation to this reconciler
(#3489). Required native stage and checkpoint cleanup must also confirm before
that failed launch's reservation is released. No separate launcher retry loop
or accounting owner is introduced.

### Turn completion includes worker teardown — 2026-10-25

The maintainer's [#2863 lifecycle ruling](https://github.com/schlessera/brain-kit/issues/2863#issuecomment-6391630082)
requires Claude and pi turns, and streaming maintenance launches, to settle
only after worker exit, stream consumption or close, and the launcher's
`released()` wait. Exit stays independently observable: a consumer waiting for
exit before draining output must not wait on its own drain. The existing
five-second release bound may expire without descriptor confirmation; it is
not proof that Bun has closed its duplicates. An abort during that wait keeps
the path's existing cancellation or failure outcome.

[#2880](https://github.com/schlessera/brain-kit/issues/2880) applies that rule
to pi cancellation before `prompt()`. The pool owns a late new or resumed
acquisition until its awaited abort finishes, then disposes it and preserves
the accepted cancellation (`cancelAcquiredSession`,
`packages/ui-backend-pi/src/session-pool.ts:177-184`). After acquisition the
runner awaits abort when cancellation prevents prompting. The signal handler
may already have requested it, so the worker session shares one abort promise:
`ended` revokes work but does not confirm teardown (`abort()`,
`packages/ui-backend-pi/src/worker-session.ts:218-236`). Its inactive path
awaits exit and protocol consumption, the awaited turn-temp close above, then
stdio release even if exit or cleanup refuses. Failed cleanup keeps the
reservation charged and remains retryable. Disposal and Stop signalling keep
their synchronous signatures; terminal reporting owns the asynchronous wait.

[#3488](https://github.com/schlessera/brain-kit/issues/3488) applies the same
rule to the loser of two concurrent resumes of one session. The pool decides
busy or reuse, and claims a reused entry, before it waits. It then awaits the
losing worker's shared inactive abort, disposes it and re-raises the original
outcome (`releaseLosingSession`,
`packages/ui-backend-pi/src/session-pool.ts:151-158`). A refused cleanup is
logged as a warning and cannot replace the busy refusal; the reservation stays
charged and the abort stays retryable. That inactive abort, like a prompted
turn's teardown, still waits for stdio release after its turn-temp close, so the
supervision hands a refused close to the reconciler only once that teardown ends
(`const teardown`, `packages/ui-backend-pi/src/worker-launch.ts:343-350`). The
reconciler's timed retry cannot make a second attempt inside it.

### Outward actions (G5)

**Google host tools — 2026-11-17 (#4201).** The
[maintainer ruled](google-workspace.md) that an own-account reversible Google
write made through the host Google tools (archive, labels, read state, stars,
brain-made drafts, guest-free events on a calendar verified private), which is
invisible to anyone else and has a recorded inverse, is not an outward action.
It may run without a card under the policy's `google` block or a remembered
approval in an untainted session, or under a session allowance in a tainted
one. Every other Google write stays outward: it asks every time and is
journaled as irreversible. The rest of this section is unchanged.

**Inside the brain, nothing is outward.** Journaled edits, commits to the
local repository and scratch output are free.

**What counts as outward.** The server classifies a tool call as outward with
deterministic rules, in the same way `bashLockKey` classifies git verbs:

- `git push` to any remote;
- `gh` and GitHub API write verbs;
- MCP tools whose descriptors declare an external effect, such as mail,
  calendar, booking or payment;
- non-GET HTTP requests that the egress proxy can see.

**What happens to it.** An outward action raises the existing approval card
unless the policy's `outward.allow` lists it:

```yaml
outward:
  allow:
    - { command: "^git push origin ", remotes: ["github.com/*"] }
```

- A force-push or other history rewrite of a remote always asks.
- Voice can refuse an outward action but never approve it.
- Autonomous turns have no outward actions.

Each outward action is recorded with its attribution. Because it cannot be
reverted, it is listed in the journal as irreversible.

**Delivered visible-command admission (#1664).** Both adapters share the
visible Git, GitHub CLI and explicit HTTP-write classifier and use the existing
per-use command cards. Named Git push destinations are read only by a
credential-free isolated maintenance command in the worker's actual startup
configuration view; the host-selected maintenance admission domain and masks
remain in force. Unknown or multiple push destinations cannot match an allow
rule. Force, deletion, mirror and prune writes ask even with a matching rule.
Approval edits are rechecked against their exact visible input; retries need
fresh per-use approval. Native Pi retains its existing refusal of voice turns;
the Claude voice gate and Pi's shared permission gate refuse outward calls.
Autonomous admission remains unchanged.

The shipped Claude and Pi tool inventories supply local brain tools and read
capabilities, but no built-in outward mail/calendar/booking/payment MCP
descriptors. The fixed outward descriptor inventory is consequently empty;
this implementation does not assign invented external effects to third-party
names. Capabilities explicitly disclose that opaque HTTPS scripts are outside
this visible-command coverage and that the egress proxy is not active.

Every visible outward admission is retained as `outward_action`, including
refusals. The existing expanded turn disclosure lists these as irreversible
external actions, names their approval decision, and does not claim that an
external action completed. Local-file restore is never offered for them.
Classification observations include the exact call identity, decision and
unknown-segment coverage; they confer no egress authority by themselves.

**Opaque network code.** A script making an HTTPS `POST` shows nothing in its
tool input, and a `CONNECT`-only proxy cannot see the method. Classification
cannot catch it, so enforcement moves to the destination. The policy names
**outward hosts**, the write APIs reachable from the user's credentials, with
defaults for the GitHub API and mail submission. A `CONNECT` to an outward
host waits on an approval card ("a command wants to connect to
api.github.com"), unless one of two things is true:

- the tool call in progress was classified and approved as that outward action;
- it was classified as a read, such as `gh issue view`.

What G5 promises is therefore:

- classified actions ask;
- unclassified connections to outward hosts ask;
- connections to other hosts are recorded, and are only limited in
  `allowlist` mode.

`egress.mode: allowlist` restricts destinations. It does not by itself approve
outward actions to an allowed host. A user who wants approval on every
destination lists the allowed write-capable hosts under `outward.hosts` as
well. An opaque `POST` to an allowed host outside `outward.hosts` is recorded,
not approved.

**The exception in practice — 2026-10-22.** The proxy cannot tell which
process opened a connection, so "the tool call in progress" is the set of
calls between their classification and their result. A connection to an
outward host skips the card only while every classified call in progress is a
visible read, or an approved outward action that names that host. A GitHub
write names the GitHub API hosts, and a push or HTTP write names its target's
host. Any unknown or opaque call in progress withholds the exception
(`createOutwardCalls`, `packages/ui-server/src/brain/turn-egress.ts:180-214`).
A background process left by an earlier call can still connect inside such a
window; the proxy records it either way.

**Built-in outward destinations — 2026-10-22.** The defaults are the GitHub
API hosts and mail submission, and `outward.hosts` adds the rest; a policy
cannot remove a default. SMTP submission is defined by its port rather than
its host, so a connection to port 25, 465 or 587 on any host is outward. The
built-in mail hosts are HTTP mail-send APIs and provider relays that also
listen on other ports: `gmail.googleapis.com`, `graph.microsoft.com`,
`outlook.office365.com`, `api.fastmail.com`, `api.sendgrid.com`,
`smtp.sendgrid.net`, `api.mailgun.net`, `api.eu.mailgun.net`,
`smtp.mailgun.org`, `smtp.eu.mailgun.org`, `api.postmarkapp.com`,
`smtp.postmarkapp.com`, `api.resend.com` and `smtp.resend.com`
(`MAIL_SUBMISSION_PORTS`, `packages/ui-server/src/brain/turn-egress.ts:76-92`).
Microsoft Graph and Exchange Online carry more than mail, so their reads by
an opaque script also wait on the card. The coordinator chose this list for
#1665; the maintainer may override it.

**Host GitHub tools — 2026-11-09 (#3791).** The
[maintainer ruled](https://github.com/schlessera/brain-kit/issues/3791) that a
hosted turn reaches GitHub only through four fixed host MCP tools:
`brain_github_issue_read`, `brain_github_issue_search`,
`brain_github_issue_create` and `brain_github_issue_comment`. Claude sees them
as `mcp__brain-ui__brain_github_*` and pi under the bare names. A relayed `gh`
and a documented "no GitHub here" were both rejected. The rest of the ruling:

- **A dedicated credential.** The tools use the host-only
  `BRAIN_UI_GITHUB_TOOLS_TOKEN` and nothing else. There is no fallback to
  `GITHUB_TOKEN` or any other token. Every subprocess audience and worker
  launch strips the variable. Workers never hold a GitHub credential, so `gh`
  and raw API calls inside a turn are never authenticated. Without the token
  the tools answer `unavailable` and send nothing.
- **Reads are untrusted input.** GitHub text returned to a turn taints the
  session as `github_result` before the model sees it. Reads see only what the
  token can see. Routing of reads and searches under G2 is ruled separately on
  #4029.
- **Writes have an allow-list.** A write goes only to a repository listed in
  the admitted policy's `outward.github.repositories` (`owner/repo` or
  `owner/*`). Anything else is refused before any card is shown. Inside the
  list, every write still raises its own exact-body approval card. Voice never
  approves a write, and autonomous turns have no write surface.
- **The Network card stays.** An unclassified connection to an outward GitHub
  host keeps its `Network` approval card (`approveOutward`,
  `packages/ui-server/src/brain/turn-egress.ts:1389-1401`); it is not refused
  outright. The hosted report behind #3791 was a compound shell command that
  ended in `curl` to `api.github.com`. The classifier reads such a command as
  opaque, so no visible-read exception covers it. Its `CONNECT` was held for
  68 seconds and then refused as `outward_not_approved`. The record did not
  show whether a card was ever displayed.

  #3799 proves this path end to end through the real WebSocket handlers. The
  card names the method and host (`CONNECT to api.github.com:443`), and the
  client's status reads `Waiting for approval: Network`. Allowing admits the
  held tunnel. Declining refuses it with `outward_not_approved` and a reason
  the tool prints. Stopping the turn cancels the connection and withdraws the
  card. If no client is connected when the card is raised, the card is held,
  logged as waiting for a reconnect, and sent to the next client that
  connects. Only the turn's own timeout bounds that wait
  (`resendPendingInteractive`, `packages/ui-server/src/ws/resend.ts:13-16`).
  No separate notification exists for a held card. A visible, classified
  read, such as `gh issue view` or a plain `curl` GET, still connects without
  a card under the exception above, but it reaches GitHub unauthenticated.
- **The model is told.** Both backends' fixed system brief names the four
  tools under the backend's visible names. It says that `gh`, `curl` and
  WebFetch cannot act as the user on GitHub. When the tools answer
  `unavailable` or `policy_denied`, the model is to report what they said and
  stop rather than fall back (`githubToolsLine`,
  `packages/ui-sdk/src/server/system-prompt.ts:323-329`). The line lives in the
  append each session retains once (the tools are in every interactive
  roster), not in the per-turn sandbox note, so it never moves between turns.
  A session retained before #3799 keeps its earlier append byte for byte.

### Untrusted input (G6)

**Google structured reads — 2026-11-17 (#4201).** The
[maintainer ruled](google-workspace.md) that a host Google tool result
composed only of host-validated structured values (Google-minted Gmail ids,
label ids and names, host-minted handles, timestamps, counts, size buckets,
flags, closed enums and free/busy intervals) is not untrusted input and does
not taint. Every other Google result taints the session as `google_result`
before it returns. A tainted session follows the rules below as written,
except that a session allowance the owner granted on a reversible Google card
admits that operation and entity for a bounded time.

**Prospective supersession — 2026-11-05 (#3599).** The
[owner-reviewed session-safety decision](session-safety-reviews.md) permits
normal policy only after individually committed verdicts resolve every trigger
and versioned collection is complete. Future trust rules are prospective;
resolving one event never clears later same-source events. This is a ruling for
qualified future implementation, not a change to the sticky runtime described
below. Other G6 controls and append-only provider history remain binding.

**Collection supersession — 2026-11-05 (#3600).** The host records every
independent input/output/proxy signal and uses a durable revisioned aggregate
for effective admission. Coverage is versioned: legacy/no-row, imported and
unsupported histories are restricted rather than inferred clean. Proven new
histories need all mandatory detector acknowledgements. Pending input restricts
before commit; durable failure/capacity facts survive restart. Pruning does not
remove unresolved identities. The [owner-review decision](session-safety-reviews.md)
authorizes this breaking-before-1.0 default; individual verdict mutation remains
unavailable in this recorder slice. The following original G6 rationale and
dated implementation history remain historical context.

**Verdict persistence supersession — 2026-11-05 (#3601).** Host-only storage
now commits one finalized occurrence's immutable safe verdict and exact request
receipt together with its new evidence revision. Complete coverage and zero
unresolved/pending inputs are still required for normal; a later same-source
occurrence never inherits that verdict. Receipt replay, expiry, capacity,
pruning, restart and permanent retirement fences preserve this scope. No owner
HTTP endpoint or review capability is enabled here. Live admission integration
remains a separate slice; this changes neither existing provider prefixes nor
the independent outward/credential/egress controls below.

**Live admission supersession — 2026-11-06 (#3602).** Effective evidence is
re-read after asynchronous approval, lock, index and recording waits at the
last host-controlled dispatch point. Only complete coverage and zero unresolved
committed evidence can restore normal policy. Standing allowances are recomputed;
completed per-use approvals retain their exact scope. Stale cards receive a
durable terminal withdrawal, without replay. New journal attribution reads the
current unresolved source; all prior journal/egress/approval facts and provider
prefixes remain unchanged. Live trust input accepts only a host revision and
notification; publication and source matching remain separate work. Ordinary
admitted governance, credentials, provider routing, outward and voice controls
remain independently enforced.

A session becomes **tainted** the first time a turn ingests content it did not
author:

- `WebFetch` and `WebSearch` results;
- staged shares in `.brain-ui/inbox`;
- reads under `workspaces/`;
- email or other MCP-sourced documents;
- files the user marks untrusted;
- **any connection from inside the worker other than the inference relay**,
  recorded by the egress proxy. This covers `curl`, CLI scrapers, headless
  Chromium and opaque scripts, whose provenance cannot be told apart. Since
  2026-11-02 a validated provider-relay request is exempt as well (#3246,
  below).

Before the egress proxy lands, Bash commands classified as fetching (`curl`,
`wget`, `git clone` and `fetch`, the `brain` scrape and import commands, and
Chromium) taint the session. Any Bash call that the classifier cannot rule out
as network-free also taints it. Erring towards taint costs only tighter
outward rules. Where the proxy runs, the classifier is off and the proxy's
connection taint is the shell signal (superseded 2026-11-03, see
[below](#shell-classifier-off-behind-the-proxy)).

Taint is sticky for the session, because that content stays in the context
window. A tainted session runs under tighter rules:

- egress switches to the policy's `taint.egress` allow-list, which by default
  is the hosts already used in the session plus the inference relay (an
  interactive turn asks before any other host since 2026-11-03, see
  [below](#tainted-destinations-ask));
- every outward action asks, even if `outward.allow` would allow it;
- writes to steering artifacts are flagged in the journal (below).

Ingesting untrusted content never blocks the turn. Taint changes only what
the turn may send out and how its writes are labelled.

**Implemented — 2026-10-22 (#1667).** The host Activity recorder marks a
session tainted when an admitted call returns: `WebFetch`, `WebSearch` and
pi-web-access's `fetch_content` and `web_search`; a file tool or brain-kit
document reader whose normalized path is under `.brain-ui/inbox/` or
`workspaces/`, or a search whose output names a file there (an absolute path
outside the brain and the strict area root counts any such segment); a
fetching or unclassified Bash call (only on a turn without the egress proxy
since 2026-11-03, see below); and any MCP tool whose server is not
brain-kit's own `brain` or `brain-ui`
(`inputTaintSource`, `packages/ui-server/src/activity/ingestion-taint.ts:99-109`).
The fixed list of external-content MCP sources is therefore "every other MCP
server", following the rule above that erring towards taint costs only tighter
rules (maintainer ruling, 2026-10-22). Historically the first source was the
session's one `taint` event; the collection supersession above now records
every signal. A write that fails stops the turn rather than leaving its
outward rules loose. Binding, duplicate checks and the write share a SQLite transaction
(`recordFirstTaint`, `packages/ui-server/src/governance/session-taint.ts:32-38`).
The hosted server runs that transaction on its write worker
(`insertGovernanceEvent`, `packages/ui-server/src/governance/events.ts:646-650`;
[#2850](https://github.com/schlessera/brain-kit/issues/2850)). A taint counts
for admission from the moment it is submitted, and a connection's first byte
waits for its taint's commit.

The admitting host hands both backends a live read of that record with the
turn's command policy. While it reports a taint, no `outward.allow` rule
applies, every classified outward action asks, its card says why, and its
`outward_action` event carries `tainted: true`. Taint is read when a call is
admitted; a call the model issued before an untrusted result arrived was not
composed from it (`prepareOutwardPlan`,
`packages/ui-sdk/src/server/outward-policy.ts:89-161`). Steering writes use the
existing journal attribution below.

Tainted egress is enforced only where the turn proxy runs: governed and strict
Claude turns on hosts with managed native storage
(`runtime.workerHost.governed.egress.active`). There, each admitted connection
other than the inference relay records an `egress_connection` taint before its
first byte. Once the session is tainted, a new connection must pass the
ordinary egress rules and also match `taint.egress.allow` or a host the
session's proxies already admitted (a record with charged bytes; the proxy
charges only after admission); otherwise it is refused and recorded as an
`egress_denial` with reason `taint_allowlist` (an interactive turn asks first
since 2026-11-03, see [below](#tainted-destinations-ask)). The taint list
narrows and never widens: deny and `allowlist` mode still apply first (`prepareTurnEgress`,
`packages/ui-server/src/brain/turn-egress.ts:220-725`). Hosts without managed
native storage have no proxy, so the Bash classifier remains their shell rule
and nothing narrows their egress.

<a id="shell-classifier-off-behind-the-proxy"></a>

**Shell classifier off behind the proxy — 2026-11-03
([#3429](https://github.com/schlessera/brain-kit/issues/3429)).** This
supersedes the unconditional Bash classifier in the implemented note above.
The classifier tainted on every shell call it could not prove network-free,
so almost every governed session was tainted by its first ordinary command
(`brain diagram --help`, `cat notes/x.md`) without reading anything
untrusted. On a turn whose worker runs behind the turn egress proxy, the
proxy already taints at the first admitted connection other than the
inference relay, before its first byte, whatever program made it. That turn
now records neither `fetching_command` nor `unclassified_command`: once the
proxy is up, the host tells the turn's recorder
(`recorder?.setEgressProxied();`, `packages/ui-server/src/ws/run-session.ts:747`),
and its shell calls skip the classifier
(`const command = shellProxied ? null : commandTaintSource(tool, input);`,
`packages/ui-server/src/activity/ingestion-taint.ts:101`). A `curl` on such a
turn taints through the proxy's `egress_connection` record. Every non-shell
source (web tools, other MCP servers, untrusted areas, marked files) still
taints there. A turn without the proxy keeps the classifier unchanged
(maintainer ruling A on #3429; B, keeping the fetching classification, and
C, the current behaviour, were rejected).

Known gap, accepted by that ruling: on a proxied turn, a shell command that
reads an untrusted local file without opening a connection (`cat
workspaces/x/README`, or a marked file) does not taint. Path detection is not
extended to shell arguments, because parsing them is the shell classifier
this ruling removes. File tools reading the same path still taint.

<a id="tainted-destinations-ask"></a>

**Tainted destinations ask — 2026-11-03
([#3430](https://github.com/schlessera/brain-kit/issues/3430)).** This
supersedes the refusal in the implemented note above for interactive turns.
The silent, final refusal read as an outage: the agent saw `proxy refused the
connection` or a bare 403, the user was never asked, and the only workaround
was a hostname-wide `taint.egress.allow`. Now, when a tainted interactive
turn's connection passes deny, `allowlist` mode and the byte ceiling but
matches neither `taint.egress.allow` nor a contacted host, the proxy asks
through the turn's tool-permission card (`toolName: "Network"`, `kind:
"command"`, never remembered as a tool grant) before refusing
(`const narrowing`, `packages/ui-sdk/src/server/egress-proxy.ts:1123-1128`). The
card names the destination, the session's first taint source and the
consequence of allowing it
(`taintedDestinationDescription`, `packages/ui-server/src/brain/turn-egress.ts:121-126`).
Concurrent connections to the same host share one card. An allowed
connection's admission adds its host to the turn's contacted hosts, and its
charged `egress_connection` record carries the host into the session's later
turns, so it is not asked for again; a different host still asks
(`const approveTainted`, `packages/ui-server/src/brain/turn-egress.ts:698-715`).
A decline refuses: the record stays an `egress_denial` with reason
`taint_allowlist`, and the 403 carries a short reason the tool can print (`function describeRefusal`,
`packages/ui-sdk/src/server/egress-proxy.ts:556-617`). Stopping the turn while the
card is pending cancels the connection, and a late allow admits nothing. Voice turns, which have no
grant surface, and autonomous turns, which have no turn proxy, refuse without
a card as before; deny and `allowlist` mode still refuse first. Maintainer
ruling A on #3430; B (ask only for reads) and C (keep refusing with an
after-the-fact notice) were rejected.

<a id="extraction-heuristics"></a>

**Extraction heuristics at admission — 2026-11-16
([#4088](https://github.com/schlessera/brain-kit/issues/4088)).** Asking for
every new host shows the card often enough to be rubber-stamped, and admits
anything sent to a host the session already reached. The policy setting
`taint.classifier: heuristics` (default `off`) runs the deterministic
heuristics #3434 measured ([the plan](../plans/extraction-classifier.md)) on
each call a tainted session makes, at the per-call admission every backend
awaits with the call's full input (`wrap`,
`packages/ui-server/src/brain/turn-extraction.ts:280-313`). The signals and
bands are pure (`classify`,
`packages/ui-server/src/governance/extraction-classifier.ts:830-845`); their
session state (shingle hashes of the files read, the hosts the tainting
content named, each site's earlier payloads) is in-memory host state, never
recorded or sent to a provider. `block` refuses the call with the reason as
its tool result, the only verdict text the model sees. `ask` raises a per-use
card naming the reason, for any call, including one to a contacted host;
voice refuses instead. `allow` relaxes only the #3430 card, only for the hosts
a readable call (a WebFetch, a visible curl/wget or `gh` read) names, and only
while that call is in progress; an opaque or unattributable call in progress
withholds it, because the proxy cannot tell which process opened a connection
(`relaxes`, `packages/ui-server/src/brain/turn-extraction.ts:377-381`). Deny,
`allowlist` mode, the byte ceiling, the outward-host card and the outward
action cards never consult it. A session this process did not observe from
its first turn, or whose state outgrew its bounds, never allows. The setting
stays off by default until a maintainer ruling on #4088 after the band is
requalified (#4090).

<a id="extraction-judge"></a>

**The Jev judge for the ambiguous band — 2026-11-16
([#4089](https://github.com/schlessera/brain-kit/issues/4089)).** Most of the
heuristics' remaining benign cards are links the tainting content named and
pagination cursors, which score in a band from 0.2 to below 0.35. With
`taint.judge.mode: jev` (default `off`, effective only beside
`classifier: heuristics`), an interactive turn puts a call in that band to Jev
instead of showing its card (`let band: Band`,
`packages/ui-server/src/brain/turn-extraction.ts:210-220`). Jev is
shown the outgoing request with its body cut at 2,000 characters, the wording
of what tainted the session and the overlap score, never the conversation,
the tainting content or a file the session read. The model is pinned to
`jev-1.13.0`, the one #3434 measured, and an answer from any other model is no
answer. `benign` admits the call and `extraction` refuses it only at or above
the floor, 0.9 by default and configurable from 0.5 to 1 (`judgeBand`,
`packages/ui-server/src/governance/extraction-judge.ts:98-100`). Every other
outcome leaves the card (`createExtractionJudge`,
`packages/ui-server/src/governance/extraction-judge.ts:165-234`). That covers
`suspicious`, an answer below the floor, no answer, a timeout, the host
client's open breaker and a missing key. The request is its own G2 data flow.
TypeSafe is the recipient `typesafe` under the web providers' routing rule, so
a conversation shown a folder the policy keeps from it, or one whose exposure
cannot be judged yet, sends nothing. A blocked budget scope, or no ledger to
charge, sends nothing either. Each request is recorded as a `typesafe`
attempt with operation `extraction_judge` against the turn, its conversation
and its UTC day, with the tokens TypeSafe reports. No rate is held for it, so
its cost is unknown, never zero (`turnExtractionJudge`,
`packages/ui-server/src/brain/turn-extraction-judge.ts:30-68`). Voice turns
never call it and keep refusing; autonomous turns have no turn proxy and so
no classifier. Answers stay host state: a judged call reaches the conversation
only as its card or its refusal, whose text is the heuristics' reason. The
setting stays off by default until the band is requalified (#4090) and a
maintainer rules on it.

<a id="refusals-say-why"></a>

**Refusals say why — 2026-11-04
([#3431](https://github.com/schlessera/brain-kit/issues/3431)).** A refusal
that does not name its cause reads as an unrelated failure. A taint refusal
reached the agent as `proxy refused the connection`. A relayed image request
the turn proxy refused reached it as `Provider network admission refused
(region not supported, or the org is not verified)`, and the agent blamed the
user's OpenAI account. Every proxy refusal with a policy cause now answers
with a status text and a body that name it: the deny list, `allowlist` mode,
the byte ceiling, an unapproved outward host, or a tainted session's host
outside its allow-list, with the session's first taint source and what the
user can do (`function describeRefusal`,
`packages/ui-sdk/src/server/egress-proxy.ts:556-617`; the source wording,
`cause: () =>`, `packages/ui-server/src/brain/turn-egress.ts:1121-1124`). The status
line carries the reason because `curl -v`, `git` and `egress-connect` print
only that line for a refused CONNECT. The provider relay passes the proxy's
reason through as the refusal body's `error.message` and an additive
`error.reason`, using the `egress_denial` reason words plus
`outward_not_approved` (`const refuse`,
`packages/ui-sdk/src/server/provider-relay.ts:574-600`). The OpenAI image
provider no longer appends its account hint to a relay refusal
(`const relayRefusal`, `packages/module-images/src/providers/openai.ts:272-274`).
A cancelled connection keeps its bare 403. The system prompt's turn-lifecycle
section names these causes and what the user can do (`A blocked connection
says why`, `packages/ui-sdk/src/server/system-prompt.ts:168`). Since #3246,
a validated provider-relay request is never narrowed by taint, so a relay
refusal never has the taint cause.

**Files the user marks untrusted — 2026-11-02
([#2673](https://github.com/schlessera/brain-kit/issues/2673)).** A user can
mark a brain file untrusted from Files, and the recorder above then treats an
admitted file-tool read of it as untrusted input: a `Read`, `Edit`, `Grep`,
`Glob`, pi `read_file`, `edit_file` or `grep`, or brain-kit's own document
reader, whose normalized brain-relative path is marked, or a search whose
output names it, records `taint` with `source: "user_marked"` as the session's
first source (`fileSource`,
`packages/ui-server/src/activity/ingestion-taint.ts:85-90`). An untrusted area
still names its own source first, and an absolute path outside the brain's
host path is not matched against marks. A mark is looked up when the call
completes; a lookup that fails counts as marked
(`const marked: MarkedLookup`, `packages/ui-server/src/activity/recorder.ts:248-254`).
Shell reads are covered only by the Bash rules above, which do not apply on a
turn behind the egress proxy (the known gap above); reads are never
blocked, and a session that read the file before it was marked is not
tainted retroactively.

The marks are host records in the UI database, never `brain.db` or
frontmatter, so they survive a restart and `brain index --force`
(`untrustedMarkOperations`, `packages/ui-server/src/files/untrusted-marks.ts:58-75`).
The maintainer settled five rules on 2026-10-23, and the host enforces each of
them on direct requests (`mountUntrustedMarks`,
`packages/ui-server/src/routes/files.ts:317-383`):

- **Rename and move (B).** A mark is keyed by its brain-relative path. A file
  that moves or disappears keeps its old-path record, which is listed as
  missing so the owner can recover by marking the new path. Nothing follows
  the rename, so the new path stays unmarked until it is marked, and the
  old-path mark applies again if a file returns to that path.
- **Authority (B).** Any authenticated principal that can already read the
  file may mark it; marking grants no further access. Only the owner may clear
  a mark, including a retained missing one. The owner is the human owner the
  storage and history routes already admit, an `owner` or `ambient` principal
  (`isHumanOwner`, `packages/ui-server/src/routes/files.ts:145-147`); no
  role is added. Clearing stops new sessions being tainted by that file and
  never removes a session's recorded taint.
- **Visible scope (A).** Files views only: a toolbar control, viewer and tree
  cues and a `Marked untrusted` list of user marks. Chat links and attachment
  rows carry no cue.
- **Missing records (A).** Only the owner may list or inspect a retained
  record whose file is gone. Every other principal sees only marks on files it
  can currently read, even a mark it made itself; the host leaves the rest out
  of rows and counts.
- **Marker identity (A).** The owner may see the marking principal's label.
  Other principals' responses carry the marking date and no identity field.

**The runtime's own traffic — 2026-11-02
([#3244](https://github.com/schlessera/brain-kit/issues/3244)).** The Claude
runtime's own calls to its vendor were worker connections too. Its first-party
event logging and feature-flag fetches, and WebFetch's domain check, reached
`api.anthropic.com` as plain `CONNECT`s. So every governed session was tainted
within its first second, before any tool ran, and WebFetch and the brain CLI's
relayed providers were then refused any new host. A relayed turn now pins the
runtime's traffic opt-out in its environment and its flag settings
(`RELAYED_TURN_TRAFFIC_ENV`,
`packages/ui-backend-claude/src/relayed-turn-traffic.ts:10-12`). It also skips
WebFetch's domain check, so on the turn proxy the host's egress policy is the
only check on a fetch (`RELAYED_TURN_SETTINGS`,
`packages/ui-backend-claude/src/relayed-turn-traffic.ts:18`). The runtime then
sends only relayed inference, and WebSearch runs inside that inference. The
taint rule is unchanged: any other worker connection still taints, including
one a tool opens to the vendor's host. A relayed provider request (#1673) is
the turn's own egress and taints as before. #3246 superseded this the same day
(below). The host's own opt-out does not
count as the operator's, so title usage is still observed
(`telemetryConfigured`,
`packages/ui-backend-claude/src/relayed-turn-traffic.ts:28-40`).

**Provider-relay requests neither taint nor narrow — 2026-11-02
([#3246](https://github.com/schlessera/brain-kit/issues/3246)).** The brain
CLI's paid providers reach their upstream through the metered provider relay
(#1673), which shares the turn proxy's admission. As first built, an admitted
relayed request tainted the session like any worker connection. Once a session
was tainted, the relay was refused any provider host the session had not
contacted. So tool order decided what worked: reranking first made a later
WebFetch of a new host fail, and WebFetch first made later reranking degrade
to `lifecycle_order`.

The maintainer selected option C. An approved host-relayed provider request
neither taints the session nor is narrowed by its taint. It still passes the
ordinary deny and allowlist rules, the exact origin, recipient and route
authorization, the byte ceilings, budget admission, cancellation and
accounting. It keeps its own `egress_connection` record, which carries
`provider: true` and never `inference: true`. The exemption belongs to the operation, never to a
hostname. Only the relay's validated routes reach the proxy's provider
admission (`relayed`, `packages/ui-sdk/src/server/egress-proxy.ts:2127-2128`), and
worker HTTP and `CONNECT` traffic cannot claim it, even to a provider's host
(`narrowed`, `packages/ui-sdk/src/server/egress-proxy.ts:1122`). Turn egress
records neither a taint nor a contacted host for the operation
(`admitted`, `packages/ui-server/src/brain/turn-egress.ts:1219-1233`). So in a
tainted session, the worker's own traffic stays narrowed away from the
provider's host.

A later turn rebuilds its contacted hosts from the session's earlier
`egress_connection` records, and a provider record there would look like a
worker's. So the maintainer added the optional `provider: true` tag, mirroring
`inference: true`, on the record of every validated provider-relay operation
(`observe`, `packages/ui-sdk/src/server/egress-proxy.ts:860-888`). The rebuild
excludes those records (`contactedHosts`,
`packages/ui-server/src/governance/session-taint.ts:50-62`), so a provider
request never gives the worker's own `CONNECT` a contacted-host pass, in the
same turn or a later one. Records written before the tag existed stay
unmarked, so they can still count for a session that already has them. That is
an additive event field, so it ships in a minor.

The accepted tradeoff is explicit. After untrusted input enters a session,
content the turn sends through the relay can still reach that session's
already-approved providers. The ruling does not declare provider output
trusted, add a recipient, clear or replace an existing taint, or relax any
other untrusted-input or outward-action rule. Browsing and the other input
sources still taint.

Rejected: (A) keep both restrictions and document them, which leaves both
tool-order failures; (B) stop the taint but keep the narrowing, which repairs
only the provider-first order.

This changes documented taint-policy semantics, with no configuration or wire
change and one additive event field, so it is a pre-1.0 breaking minor
([integration contract](../integration-contract.md#provider-relay-requests-and-session-taint-breaking-before-10-3246)).
There is no opt-out field. A host that relied on taint to fence its approved
providers after untrusted input has two levers left: the ordinary egress deny
and allowlist rules, and the exact origins in `BRAIN_UI_CLI_PROVIDER_ORIGINS`.

The capabilities note states the taint sources, these rules, whether this
turn's egress is narrowed or explicitly not enforced, and the session's first
recorded source once it is tainted (`workerOutwardNote`,
`packages/ui-sdk/src/server/outward-policy.ts:268-272`). The note is a sandbox
fact, so a change reaches the model once, at the end of the next turn's
message ([provider history](provider-history.md)).

Files the user marks untrusted are not detected yet: no marking mechanism
exists. That source is tracked separately.

### Steering artifacts (G7)

Steering artifacts include `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, Pi context
files, `.claude/`, `.agents/`, `.pi/`, `.mcp.json`, and
`context/scheduled-tasks/`. The finite configuration seed mapping is consumer-qualified:

- The core CLI loads `brain.config.ts` or `brain.config.json` at the canonical
  brain cwd (`loadUserConfig`, `packages/core/src/lib/config.ts:660-694`).
  Host commands bind that cwd to the selected brain (`function hostSpawn`,
  `packages/ui-server/src/brain/host-boundary.ts:1017-1028`).
- Bun startup uses root `bunfig.toml` and `package.json`; retained literal
  preload/module inputs can identify a nested module's nearest package scope.
  The inventory walks parent directories only within the originating journal
  scope and includes that `package.json` as module-resolution metadata, without
  activating its scripts. This follows Bun's
  [module resolution](https://bun.sh/docs/runtime/module-resolution) and
  [startup configuration](https://bun.sh/docs/runtime/bunfig) rules.
- Claude's project MCP location is root `.mcp.json`; its cwd is the selected
  brain (`const sdkOptions`, `packages/ui-backend-claude/src/sdk-options.ts:313-330`).
  Existing instruction, skills, `.claude/`, `.agents/`, `.pi/` and scheduled-task
  surfaces remain unchanged. Their retained module references can likewise
  identify package metadata within that same scope.

A manifest or lockfile in a dependency tree or cloned workspace does not itself
identify a consumer. Declared projects/scripts do not establish execution.
Root-only discovery was rejected because genuine nested module consumers need
package metadata; any-depth basename discovery was rejected because incidental
clones and dependencies became false seeds. No repository configuration is
executed during discovery. Conditional package maps, computed configuration,
unsupported commands and unobserved working directories remain coverage
limitations; this finite mapping never claims arbitrary shell/runtime coverage.
Ignored, oversized, unreadable and opaque genuine inputs remain named as
classification limitations (`nativeJournalSteeringInputs`,
`packages/ui-server/src/brain/journal-steering.ts:198-215`).

The journal follows only data-only references with a supported input role;
quoted strings and file extensions do not establish consumption. Seed selection
is now consumer-qualified independently of reference classification (#2028). The finite mapping is in
(`steeringReferences`, `packages/ui-server/src/brain/journal-reference-roles.ts:29-210`):

| Consumer | Followed input role | Resolution and limits |
| --- | --- | --- |
| Claude instruction imports | Standalone unquoted `@path` lines outside code, recursively to four hops | File-relative literal input, including extensionless text. Inline/escaped/ambiguous forms remain unknown. See the [consumer documentation](https://code.claude.com/docs/en/memory#import-additional-files). |
| Bun [`bunfig.toml`](https://bun.sh/docs/runtime/bunfig#preload) | Root and `[test]` `preload` arrays | Local module references relative to the config file; other properties such as install caches are not inputs. |
| `package.json` | `scripts` executable, known interpreter entry point and preload flags | A single literal command/argv relative to the manifest directory. Bun/Node entries and `--preload`, `--require`, `-r`, `--import` inputs are followed; ordinary arguments/output paths are not. Shell programs, aliases, substitutions, compound commands and unsupported flags stay unknown. |
| Claude settings | `hooks.<event>[].hooks[]` with `type: command`, `command` and optional `args` | Executable roles relative to the scope root; the installed SDK settings schema supplies these fields. Prompt-hook text and arbitrary properties are not file references. Plugins remain unknown. |
| `.mcp.json` | `mcpServers.<name>.command` and `args` | Same literal executable/interpreter roles; network server URLs and ordinary arguments are not local steering dependencies. |
| Pi settings | `extensions`, `skills`, `prompts`, `themes` arrays | Relative to the settings directory, matching the installed `DefaultPackageManager.resolve` consumer. Computed/glob/package/directory discovery stays unknown. |
| Core JSON config | Local `modules` keys | `<key>/module.ts`, then `module.js`, relative to the config, as the core loader selects. Package modules and TypeScript config evaluation stay unknown. |
| Local JS/TS inputs | Literal module imports/exports/requires identified by Bun's parser | File-relative bounded resolution, including genuine text/extensionless resources. Runtime resource reads, computed imports and package resolution remain unknown. |

This mapping was checked against core's (`loadModules`,
`packages/core/src/lib/module-loader.ts:146-154`), (`importManifest`,
`packages/core/src/lib/module-loader.ts:271-303`), Pi's (`build`,
`packages/ui-backend-pi/src/session-resources.ts:93-137`) and the installed
Pi 0.99.2 package-manager/settings consumers and Claude SDK 0.3.293 settings
schema. Nothing imports or evaluates repository configuration on the host.
Followed JSON resources do not acquire configuration-consumer semantics merely
from a basename; configuration roles belong to known seeds. Both retained-object
and sealed-root readers share classification and the
1 MiB input bound (`nativeJournalSteeringInputs`,
`packages/ui-server/src/brain/journal-steering.ts:198-215`). Ignored, unreadable,
oversized, unsupported or ambiguous inputs are named as coverage limitations;
unknown never fabricates a consumed path or a claim of complete runtime coverage.

The resolved disposable index and its `-wal`, `-shm`, `-journal` sidecars are
excluded by exact journal-relative identity before reference lookup. Core's
current identity is `<root>/.brain-index/brain.db` (see "The index directory"
under G2), established by (`initContext`,
`packages/core/src/lib/context.ts:36-52`); core has no configurable index-location
field. Internal callers may supply an already resolved identity without
executing configuration. This excludes no unrelated same-basename resource.
The inventory preserves scope boundaries, policy exclusions and bounded
readers (`steeringInventory`,
`packages/ui-server/src/brain/journal-steering.ts:29-194`).

The maintainer selected role classification over an index-only exception,
script-extension whitelist or their combination (#2026): none of those
alternatives distinguishes a genuine extensionless instruction input from an
ordinary output or data argument. This changes classification only; operational
file presentation and observed-path accounting remain separate.

Changes are allowed and journaled with class `steering`. The single initially
collapsed turn disclosure includes the steering count; expanded steering comes
first. Review uses the existing raw diff reader and user per-file/whole-turn
revert controls. No extra collapsed banner or steering-group action is added.
Policy is separate, class `policy`, excluded from the steering count, and only
the approved user route writes it.

The [approved review hierarchy](https://github.com/schlessera/brain-kit/issues/1846#issuecomment-6197338526)
keeps retained changes ahead of configuration-identification inventory. Stored
class, scope, ignored flags and kind group each change once; filenames never
suppress observations or infer a writer. Ignored paths retain their metadata
explanation separately from other nonregular entries, and genuine missing
versions retain their own reasons. The optional authoritative configuration
coverage summary supplies a compact incomplete glyph outside label truncation;
omitted and unknown evidence never claims completeness. Turn facts collapse
without hiding retention, shared-writer, partial or budget warnings. Every
configuration path remains in the filterable, bounded-height list; filtering
announces once 500 ms after the last input. Same-turn reads retain the prior
details, filter, scroll, focus and open disclosures until replacement, including
read errors. Session/turn changes and unavailable retained states cannot reuse
another window's details. This changes review hierarchy, not capture, changed
path counts, retention, budgets, attribution or recovery authority.

Each steering observation retains a governance event and shared-window
attribution. If an existing same-session/turn taint event precedes an agent
observation, the journal retains its source ID with that change. Replay never
infers taint from a later event, and absence of evidence does not assert complete
untrusted-input detection. User history operations are not tainted agent writes
(`async function observe`, `packages/ui-server/src/brain/turn-journal.ts:1702-1936`).

Claude auto-memory persists outside the authoritative brain. Its validated
native copy-out wraps each changed direct `.md` note in host journal retention:
exact before/after objects and the private destination are staged and pinned
before saving; only a successful save publishes the attributed steering change.
The logical `claude-memory://<note.md>` path and `claude_memory` scope cannot
collide with a canonical brain-relative path. Host directories, credentials,
transcripts and settings never become journal change entries. Taint is captured
from existing session/turn evidence at save time, not inferred on replay.

The existing reader and authenticated per-file/whole-turn recovery use the
private saved destination. Current bytes and saved-directory identity must match
before restoration, preserving later memory. Revert is user-attributed and
journaled for Undo; voice/agent/autonomous actors gain no recovery authority.
Ordinary persistence never deletes notes. Refused or interrupted saves retain
truthful partial/unconfirmed history, including the window between file commit
and receipt finalization. Staged raw versions remain under the same aggregate
cap, active pins and completed-turn retention/collection. This is the external
memory completion of the earlier 0.42.0 steering slice, not a widening of memory
providers or a claim of capturing intervening external writes. The copy-out
boundary is `const write`, `packages/ui-backend-claude/src/worker-state.ts:210-224`;
retention/finalization is `persistClaudeMemory`,
`packages/ui-server/src/brain/turn-journal.ts:2613-2700`; destination-bound recovery
is `const target`, `packages/ui-server/src/brain/turn-revert.ts:326-362`.

### Concurrent edits

Parallel sessions, autonomous proposals, server routes and the user can all
edit the same file. None of them may silently overwrite another; there is no
last-write-wins.

**Server routes already refuse.** They refuse a stale base (`stale_base` in
the application route). Revert does the same.

**Native write tools refuse as well:**

- A `PostToolUse` hook records the hash each session last read for each path.
- A `PreToolUse` hook on `Write`/`Edit` (and pi's direct tools) compares the
  current hash with that record.
- If another actor changed the file in between, the tool is denied with "changed
  since you read it; read it again". That is recorded as a roadblock.

**Shell writes are detected after the fact, at observation granularity.** They
cannot be checked before they happen. Each observation point records a
version: the turn start, every tool completion, the 15-second scope snapshots
and the turn end. The journal compares each changed path with other actors'
entries that overlap this turn's window. When both changed a path, every
version an observation captured is kept, and the entry is marked as a
conflict. The user resolves it from history by keeping one version or keeping
both, as `brain sync` does.

The history reader names explicit retained observations rather than inferring
exclusive "mine" or "theirs" ownership. A conflict requires two distinct
observed after-versions sharing an overlapping turn; one version remains shared
attribution. User choices use the existing authenticated history operation,
comparing current raw state with the reviewed latest observation before effects
(`resolveSelection`, `packages/ui-server/src/brain/turn-revert.ts:135-197`).
Keep both creates the other version beside the selected file with sync's
numbered `-remote` convention, using exclusive descriptor-rooted creation,
existing CAS leases and explicit coverage for its final generated name
(`createJournalSibling`, `packages/ui-server/src/brain/revert-files.ts:196-286`).
The same user journal records both effects and enables stale-safe Undo; index
refresh follows. Nothing here promises atomic merging or recovers an
unobserved overwritten version.

**The guarantee is narrower than "nothing is lost".** A version that one shell
write created and another overwrote between two observations was never
captured, and it cannot be recovered. The guarantee is:

- no **observed** version is lost;
- every overlap that shows up as an observed change on a path is reported.

Two writers that change a path and restore its original bytes between
observations leave no trace, and none is promised.

Closing the gap completely would need a capture on every write, which means
either file watching (rejected below) or serializing writers (rejected with
precise attribution).

## What each profile tells the agent

The capabilities note from #1626 is the only generator of this statement. It
renders from the resolved mount list, the resolved policy, the worker-state
budget from #1621 and #1625, and the host status from #1632, so the statement
and the enforcement cannot drift.

| Profile | The note states |
| --- | --- |
| `governed` | The brain is writable, and changes are journaled and revertible by the user. The read-only paths are listed, along with the reason each is protected. The three write areas, and that links must point into the brain or `.brain/scratch/`. The active budgets and how much remains. The blocked and confirmed command patterns. Egress mode, or that egress is unrecorded. The policy hash, and that the policy can be read but not written, with changes proposed through the approval tool. |
| `strict` | The brain is read-only. Edits go through `write_file`, `edit_file` and the curated tools, and a direct write fails with `EROFS`. The named writable areas. Budgets, commands and egress as above. |
| `restricted` | Unchanged: the autonomous system prompt and its roster. |

The delivered host note (#1654) receives history availability through the
existing resolved sandbox. The shared renderer is
(`workerSandboxNote`, `packages/ui-sdk/src/server/worker-sandbox.ts:841-963`).
Journaling is stated as active only after this
turn's real observation window is admitted; user restoration additionally
requires the concrete mounted history service and a non-voice turn. Missing
host facts stay unrecorded, and hosts missing a service do not promise it.
Both adapters inject the shared generator's exact protected paths/reasons and
history statement. Only the authenticated user can restore retained observed
paths through history; the agent gains no revert or Undo tool. The statement
preserves overwritten-between-observations and stale-conflict limitations,
with no automatic revert and no new budget or egress authority.

An `EROFS` or a refused write under any profile names the rule that refused it
and the allowed alternative. It is also recorded as a governance event.

## Roadblocks and governance events: tracked, not noise

The product principle and ruling 7 together require one record of everything
that got in a turn's way. Each record is machine-readable, kept on the host and
quiet by default.

### Governance events

Every sandbox or governance intervention writes one versioned JSON record:

- auto-promotions and refused promotions;
- policy blocks and confirmations;
- read-only refusals;
- tier A and tier B quarantines;
- budget warnings and blocks;
- egress denials;
- `strict` fallbacks;
- revert conflicts.

Each record carries `kind`, `schema_version`, the turn, the session, the time
and fields specific to its kind. Records go in a governance-event table in
`brain-ui.db`, kept with the session rather than with the 7-day span detail.

#1651 built the table, its one validating writer and the read endpoint. The
[HTTP specification](../http-api.md#governance-events-additive-1651) lists
every kind's payload. Each event also carries the attribution: the actor, the
model and the profile. An event whose turn never named a session, such as a
new conversation refused at admission, has no catalog row to live with and is
kept for 90 days.

### Main-model attribution timing

The maintainer's 2026-10-16 ruling (#2037) chooses additive runtime main-model
identity propagation and guarded active-turn journal binding. Admission remains
before worker execution: explicitly configured identity is usable immediately;
runtime defaults remain unknown until the backend reports its executing main
model. Helper/subagent usage and mixed-model totals cannot choose that identity.
Runtime reports are scoped to the current turn and session; cancellation,
completion and a reused bridge cannot revive or change a finished turn.

Governance records are snapshots of identity known at emission. Earlier nulls
remain null in stored, live, replayed and exported evidence. Only the correlated
active journal summary gains the reported identity; there is no backfill,
amendment stream or read-time enrichment. This deliberately accepts incomplete
early attribution rather than rewriting emitted evidence or introducing an
unselected provenance representation. An admission refusal cannot acquire an
invented runtime identity. See the [interface contract](../integration-contract/package-api.md#interactive-main-model-identity-additive-2037).

### Roadblocks

A roadblock is a failed step inside a turn. The kinds are:

- a tool error;
- a nonzero shell exit;
- `EROFS` or `EACCES`;
- a permission or policy denial;
- a budget block;
- a network refusal;
- a repeated attempt at the same intent.

**How roadblocks are classified.** The server classifies them from the Activity
frames it already relays, and from the governance events, with deterministic
rules and no model call:

- An **episode** opens at a failed step and resolves at the next successful
  step of the same tool family. Without that path it remains unresolved.
- The episode records the failing calls, the **resolving path** if there was
  one, and the **waste**: the tokens, cost and time spent between failure and
  resolution.
- **The remedy class.** A resolving capability the turn already had means
  **guidance**; a turn-temp workaround means **capability**. An unresolved
  episode with exactly one failure, no retry and a later eligible success is
  **abandoned**. Repeated unresolved failures remain **capability**.
- **Unresolved waste has an accounting boundary.** After the last failure is
  known, the first successful call of any family that starts strictly later
  bounds waste at its start. A success already in flight does not qualify.
  Without one, waste runs through turn end. Usage is sampled at the boundary;
  final turn usage is used only for a turn-end bound. Unknown evidence stays
  unknown. Actual same-family resolution retains its original bound/remedy.

**Superseding the original rule (#2034, maintainer decision 2026-10-16).**
Originally every unresolved episode meant capability and waste through turn
end. This exaggerated isolated missing-path probes even after successful work
on another path. The selected boundary and abandoned inference are deterministic
accounting/diagnostics: an unrelated success can underestimate causal waste,
and neither proves the missing capability became available or intent was
satisfied. Semantic `resolution` remains null without a same-family resolving
path. Keeping the old upper bound preserves noisy rankings; bounding alone
still labels isolated probes capability; direct-only attribution misses recovery
effort; cross-family intent inference would require unselected heuristics or a
model. Historical stored events are retained without reclassification.

**How #1671 built it.** The turn recorder already sees every relayed frame for
both backends. It keeps each call's tool, input, result and denial, and at
turn end it classifies them together with the turn's other governance events
(`export function classifyRoadblocks`,
`packages/ui-server/src/governance/roadblocks.ts:700-703`). Each episode is stored
as one `roadblock` event; the
[HTTP specification](../http-api.md#governance-event-kinds) gives its fields.
The choices that shape the report:

- **Families are narrow enough to mean "the same intent".** A shell call's
  family is its program, plus the subcommand for multi-command programs such
  as `git push`. Compound-command headers and reserved words are structure:
  `for …; do git push …; done` shares the plain `git push` family. Conditions,
  iteration lists and case patterns do not become the body program. This
  remains a segment-based heuristic rather than a full shell parser.
  Otherwise any later `ls` would resolve a failed `git push`.
  File tools from both backends share `file_write` and `file_read`, so Claude's
  `Write` and pi's `write_file` group together.
- **Failure causes are read from what each backend reports.** Claude Code
  marks a failed command as an error and appends `Exit code N`. It treats exit 1
  of `grep`, `rg` and `diff` as an answer. The classifier does the same for
  both backends, but only when one of those programs ends a single pipeline,
  because in a command list the status could have come from another member.
  pi's `bash` output ends in `[exit N]` without an error flag. The pi tool now
  writes that line after its output clip, so a long failing output still ends
  with it. `EROFS`, `EACCES` and `EPERM` text makes a failure `fs_denied`, and
  resolver or connection errors make it `network_refused`.
- **Governance events outrank the text.** A `policy_block`,
  `read_only_refusal`, declined `policy_confirm` or `outward_action`, or
  `egress_denial` written while a failed call ran sets that call's category
  and is cited in `eventIds`. `budget_block` and `scope_cap` stand on their
  own, as does a backend's own `max_budget` or `max_turns` ending.
- **The signature is a grouping key, not a log line.** It keeps the family,
  the program or a structural target directory and the cause. It drops file
  names, arguments, hosts, directory names the user chose and absolute roots,
  so the report can rank one roadblock across sessions without storing what
  the agent wrote.
- **Order follows what the agent could know.** A failure sits on the timeline
  when its result arrived, so a parallel call that started earlier never
  counts as the way around it.
- **Waste is measured, never estimated.** Tokens and cost come from cumulative
  usage reported during the turn, including source-qualified completed inference
  from interactive, voice and autonomous turns. Missing token or cost samples
  remain `null`; a final result total cannot fill an earlier boundary. Time is
  always recorded.

**The report.** Session history and Activity live only in the host's
`brain-ui.db`. The `brain` CLI never opens that database, and workers cannot
reach it. So the report is an authenticated server endpoint that returns
JSON, and the agent reads it through the existing `query_activity` bridge
tool. It is not a `brain` subcommand.

The endpoint ranks roadblock signatures across sessions by frequency and by
waste, each with its suggested remedy class and example turns. #1672 implements
four separate rankings (count, measured tokens, measured cost, time) through
one retained-event aggregation (`export function queryRoadblockReport`,
`packages/ui-server/src/governance/roadblock-report.ts:37-139`). Mixed remedies are
reported as guidance/capability/abandoned counts. The default actionable view
excludes abandoned episodes before grouping, ranking, totals and example turns;
`remedy=all` includes them and a named remedy selects only that class. This
filter is identical over HTTP and `query_activity`; retained event reads still
expose the original evidence. Unknown-cost
and unknown-token counts accompany sums of known values, which remain null
when no measurement exists. [The tool contract](../integration-contract/mcp.md#chat-ui-in-process-tools-mcp__brain-ui__)
specifies limits and deterministic ties. Everything stays
on the host, and nothing is sent anywhere.

### What reaches the user

Only two things are user-facing: the journal with its revert, and a budget
warning, block or refusal. Ruling 4 asked for both to be visible. Everything
else here is read through the report.

## Alternatives rejected

- **Keep the read-only default and add more server routes.** Ruling 1 rejects
  it. Every unrouted tool, from Chromium to `git fetch`, would need its own
  route. Production showed that the gap is the way the maintainer works, not
  an edge case.
- **Writable overlays or copied authoritative brains.** They were declined on 2026-10-05,
  and they would also hide one session's writes from parallel sessions until
  commit. The complete read-only startup execution view is the explicit
  2026-10-12 exception, with separate server-validated output publication.
- **File watching.** inotify misses changes under load and has watch limits.
  fanotify needs capabilities that the unprivileged worker host lacks.
- **Landlock to deny protected paths.** Landlock only grants rights on
  hierarchies. It cannot deny a name inside a writable one.
- **A read-only root with each top-level entry bound separately.** It would
  stop absent root-level names. But renaming over a bind-mounted file returns
  `EBUSY` (measured above), which breaks atomic saves and `git checkout` of
  root files such as `CLAUDE.md`.
- **Hash-activated policy (R36).** It adds friction without protection, given
  the mounts. See [The policy file](#the-policy-file).
- **Policy inside `brain.config.ts`.** That file is executable code that the
  host imports. Policy must be data.
- **Audit or journal in `brain.db`, or in Markdown.** The first is disposable.
  The second makes every turn write the brain it is journaling.
- **A TLS-intercepting proxy.** It would put a host CA and decrypted
  credentials inside the record path. Host-level records are enough for
  per-turn limits.
- **A pluggable policy engine or monitor interface.** Excluded by the
  no-new-seams rule. One concrete schema and one set of monitors.

## Questions left open

- **SSH egress.** Whether SSH goes through `CONNECT` with a `ProxyCommand`
  helper or keeps host networking under an explicit policy flag is settled by
  the egress measurement. The recommendation is the helper, so that the
  namespace is uniform.
- **Policy grants for autonomous turns.** Ruling 3 defers them. This schema has
  no key that reaches autonomous turns, so adding one is a later, separate
  ruling.
## Settled release defaults

The [maintainer’s later ruling on #1636](https://github.com/schlessera/brain-kit/issues/1636#issuecomment-6114233107)
settles both calls on 2026-10-11: `governed` is the default in 0.42.0 despite
interim maintenance-worker credential exposure, which host status states until
the relays and mirror land. `strict` remains opt-in. `governed` also remains
available without a separate-uid helper, with mask-only protection stated in
host status; the hosting template always ships the helper.

## Host-owned web-search direction — 2026-10-15

The [maintainer's C ruling on #1863](https://github.com/schlessera/brain-kit/issues/1863#issuecomment-6187551558)
settles provider configuration, credentials and authenticated web-search execution
on the host. Ordinary Pi workers request the capability through a constrained,
authenticated bridge. This supersedes the earlier worker configuration-snapshot
direction; it does not authorize provider credentials in worker files or
environment, host HOME exposure, repository code in a credentialed executor,
cross-session result sharing or expanded restricted autonomous authority.

This is policy for the pending integration, **not a statement that the relay is
shipped**. Existing egress, credential and spend-coverage limitations above
remain true until their implementation is qualified. The bridge must preserve
per-turn permission, data-routing, taint, attribution and budget admission,
including extraction fallbacks and nested model calls. Unknown external spend
remains unknown; host-owned execution alone does not measure every paid call.

[#1969's comparison](../plans/host-owned-web-search.md) examines pinned upstream
MCP and a real full-extension executor, their feature/auth losses, trusted
adapters and bounded offline worker evidence. The
[maintainer's timing ruling](https://github.com/schlessera/brain-kit/issues/1863#issuecomment-6188083290)
reserves the executor choice until that comparison is reviewed. Neither this
amendment nor a successful plain-search prototype selects an executor or grants
additional host model, UI, browser, shell or credential-command authority.

### Executor, workflow and credential rulings — 2026-10-15, built in #3686

Three later rulings on #1863 settle what the paragraph above left open, and
#3686 builds them:

- **Executor A** ([ruling](https://github.com/schlessera/brain-kit/issues/1863#issuecomment-6194810790)):
  the full upstream extension runs in an actual trusted Pi session on the
  host. The host web executor (`packages/ui-backend-pi/src/web-executor-entry.ts`)
  is one child process per principal's session, started by the broker
  (`packages/ui-server/src/web-tools/host.ts`). It loads exactly one
  extension, the pinned `pi-web-access` 0.41.0 (`PINNED_WEB_EXTENSION`,
  `packages/ui-backend-pi/src/web-executor.ts`), from the backend's own
  dependency, and refuses to start if anything else loaded. Discovery,
  skills, prompts, themes and context files are off and its settings are
  empty and in memory. Its cwd, HOME, Pi agent directory, cache and temp
  are a fresh private directory beside the UI database, which every worker
  already has masked. No repository extension, hook, setting or brain file
  enters this credentialed process.
- **Workflow A** ([ruling](https://github.com/schlessera/brain-kit/issues/1863#issuecomment-6197482861)):
  only `web_search`, `fetch_content`, `get_search_content` and
  `source_check`. No model turn runs: each call goes straight to the
  session's tool pipeline (`runToolCall`) with the session's real extension
  context, so commands, shortcuts and nested callbacks are unreachable. The
  executor's sanitized copy of `web-search.json` also turns off the
  workflow, curator, summary, image, video and YouTube paths and every
  command, so none of them is available through configuration either.
  GitHub repository cloning is off as well until
  [#3687](https://github.com/schlessera/brain-kit/issues/3687) qualifies
  the executor's subprocess egress.
- **Credential exclusion A** ([ruling](https://github.com/schlessera/brain-kit/issues/1863#issuecomment-6197680635)):
  no browser-cookie, browser-profile or keyring discovery and no
  `!command` credential. The sanitized copy forces `allowBrowserCookies:
  false`, drops the cookie profile and removes every credential-command
  value; the executor's private HOME holds no browser or `gh` login. Literal
  keys and the catalog's environment variables remain under the existing
  trusted host policy. Opt-in adapters are
  [#1989](https://github.com/schlessera/brain-kit/issues/1989).

These features are reported unavailable from one list,
`WEB_TOOL_UNAVAILABLE_FEATURES` (`packages/ui-sdk/src/server/web-search.ts`).
The Settings route, its card and the system-prompt brief all read that list,
and a call that asks for one answers `unsupported`. Mandatory egress and
per-call admission are [#3687](https://github.com/schlessera/brain-kit/issues/3687).
Subscription and current-model search is [#3688](https://github.com/schlessera/brain-kit/issues/3688).
Until those land, the egress and spend-coverage limits above still hold for
the executor.


#### The executor's mandatory egress route — built in #3687

Item 3 of the bridge design (`docs/plans/host-owned-web-search.md`) is built
as an operating-system boundary, not as proxy settings. The pinned extension
honours `NO_PROXY`, sends loopback directly and can spawn `curl`, so proxy
variables alone would not contain it. The executor therefore runs under
bubblewrap in its own user, network, IPC, UTS and PID namespaces, and its only
route out is a session-owned host egress proxy, reached through the same
trusted loopback bootstrap the turn workers use (`webExecutorBoundary`,
`packages/ui-backend-pi/src/web-executor.ts`).

Under the proxy's new destination policy (`EgressDestinationPolicy`,
`packages/ui-sdk/src/server/egress-proxy.ts`), the proxy resolves each
destination itself and refuses an answer containing any non-public address.
It connects to the address it checked, so a rebinding resolver gets no second
chance. Each redirect hop is a new connection and is checked the same way.
Two choices made here, open to review:

- The host's own `ssrf.allowRanges` in `web-search.json` may admit private
  ranges, because it is the owner's configuration. Metadata addresses stay
  refused regardless.
- Ports are 80 and 443, and one executor session may move 64 MiB.

Without TLS interception the proxy cannot see request headers. A guard inside
the executor (`guardCredentialRedirects`,
`packages/ui-backend-pi/src/web-credential-guard.ts`) refuses to carry a
provider key across a cross-origin redirect, whether `fetch` or the caller
follows it. The first destination of a request remains the extension's
choice from the host's configuration and its pinned code. The executor's
copy of the configuration sets `ssrf.trustEnvProxy`, so the extension leaves
name resolution to the route.

#### Per-call admission of the executor's recipients — built in #3687

Item 4 of the bridge design reuses the admission a turn already has. Each
forwarded call carries its turn's authority (`createWebAccess`,
`packages/ui-server/src/ws/bridge-capabilities/web.ts`), built from the
turn's frozen policy, the conversation's recorded exposures and the turn
budgets, never from anything the worker or the executor says:

- **Recipients.** A web provider is a recipient in the provider policy's
  sense, as Apify is. Curated provider ids and the pinned extension's API
  hosts name one (`webHostRecipient`, `packages/ui-server/src/web-tools/recipients.ts`).
  Vendors that also serve inference keep their inference names, so Gemini is
  `google` and OpenAI is `openai`. A host-configured `exaBaseUrl` or
  `firecrawlBaseUrl` names its provider too.
- **Where it applies.** A provider the call names is admitted before anything
  is dispatched. Every connection the executor opens is attributed to the call
  in flight, and one to a provider host is admitted again for that turn
  (`admitConnection`, `packages/ui-server/src/web-tools/host.ts`). That covers
  the automatic chain, extraction fallbacks such as Jina's reader, and nested
  model calls such as Gemini's URL context, which no call field names. A
  connection with no call in flight, or one that could belong to two turns,
  is refused. The executor opens one connection per request, so a reused TLS
  tunnel cannot carry a request the host did not admit.
- **Data routing (G2).** The rules are Apify consent's: nothing leaves for a
  recipient from a conversation that has shown it a provider folder the policy
  keeps from it, and an exposure the host cannot judge refuses
  (`webRoutingRefusal`, `packages/ui-server/src/web-tools/routing.ts`). This
  extends ruling 3 of #2695, under which G2 governed only the inference
  recipient: a web provider receives text the model wrote, which can quote
  any folder the model was shown.
- **Budget.** A blocked scope refuses the request. Each admitted provider
  request is recorded as a dispatched relayed attempt with no usage
  (`observeWebProvider`, `packages/ui-server/src/brain/turn-budgets.ts`), so
  the receipt counts it in `unknownRuns` for the turn, conversation and day,
  and never as zero. No web provider reports a price, so none is ever settled.
- **Taint and attribution.** These were already in place since #3685: each
  call taints the session before it runs and its result is recorded before
  the model receives it, through the turn's input-safety collector, and the
  owner sees both in the chat's safety history. Call receipts carry the
  principal, session, turn and tool-call id.
- **Outward actions.** The executor performs none. Its configuration turns off
  every workflow, command and model mode that would act. A provider request
  sends a query or a URL, and a page fetch reads.

What stays unmetered, stated rather than hidden: pages the call fetches are
egress-policy territory (G5), checked by the route for address, port and
bytes but not for routing; a provider configured by hand outside the curated
catalog is reached as a page, so its routing is not checked and its spend is
not counted; and the receipt's `coverage` text keeps saying that other
provider and tool spend is not metered.

#### Subscription and current-model search on host-owned Pi auth — built in #3688

The #1863 ruling of 2026-10-15 requires OpenAI search on a Pi ChatGPT/Codex
login and on the current model; an API-key-only or standalone-MCP substitute
does not meet it. Both upstream paths read the extension context's model
registry and current model, so the executor's session supplies them, and the
credential stays where the turn's own inference keeps it: on the host relay
(#1665).

- **Which model.** Only a turn whose inference runs on the host relay lends a
  model, and it lends the one it was admitted for: its declared or saved
  profile's provider and model, its credential store and its admitted
  recipient origin (`piWebModelAccess`,
  `packages/ui-backend-pi/src/host-inference.ts`). The backend sets it on the
  host side of the bridge (`createPiBridgeTools`,
  `packages/ui-backend-pi/src/bridge-tools.ts`); the tool input schema refuses
  a `model` key, so the worker cannot name one.
- **The credential.** For each call the executor host starts that model's
  relay into the executor session's own egress directory and stops it when the
  turn's calls are done (`modelLender`, `packages/ui-server/src/web-tools/host.ts`).
  It is the turn relay's own code path, so refresh and writeback, the command
  refusal, the authorized origins and the admitted-recipient check are
  unchanged. The executor is told the credential's kind and the relay's
  socket (`WebModelGrant`), never the credential. One session lends one turn's
  model at a time.
- **Inside the executor.** While a call holds the grant, the session's model
  runtime knows exactly that model from Pi's built-in catalog, with a
  placeholder credential of its kind, and the session's current model is that
  model; between calls it knows none. It runs no model itself and cannot log
  in, out or register providers (`createWebModelScope`,
  `packages/ui-backend-pi/src/web-model-scope.ts`). A request to the model's
  official endpoint goes to the relay, and one that names any other model,
  such as an `openaiSearchModel` override, is refused before it is sent. A
  model outside Pi's built-in catalog is refused.
- **Admission.** The relay's requests pass the executor route's per-call
  admission, so `chatgpt.com` and `api.openai.com` are the `openai` recipient
  for data routing and budget, counted once per request although the relay
  admits again just before dispatch.

What is not claimed: no live ChatGPT/Codex login or OpenAI current-model
search was exercised. The offline proof is a fictional stored login and a
loopback provider. Claiming support for real subscriptions needs a separately
authorized live-login qualification of both paths. Kimi's login stays outside
the curated catalog, and Pi's other subscription logins are not relayed for
web search.

#### Approved host OAuth refresh placement (2026-10-16)

The #1665/#1666 maintainer ruling moves stored-login Claude OAuth refresh to
the host, replacing the earlier native-worker ownership of that operation.
The [runtime amendment](claude-code-runtime.md#host-owned-stored-login-refresh-2026-10-16-amendment)
binds the bounded protocol, credential-maintenance serialization, offline
qualification and activation gate. Native login acquisition, Pi's supported
native auth runtime, per-request provider identity and billing, and the ban on
provider credentials in governed worker files/environment remain binding.
Delivering the internal resolver does not activate the ordinary worker relay or
qualify the remaining egress paths and socket isolation.
