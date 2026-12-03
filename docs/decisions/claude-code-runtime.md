# Decision — the Claude Code binary is the one the Agent SDK ships

Why the Claude backend should run the Claude Code binary that arrives inside
`@anthropic-ai/claude-agent-sdk`, pinned by the lockfile, instead of one the host
installs and updates on its own; why the server records which version ran; and
how the behaviours measured against one version get re-checked when it moves.
Decided by the spike in #183 on 2026-09-23. This is the design record, not a
status file — the work it implies is in the issues linked at the end.

## The problem

Several places in the tree carry behaviour measured against one runtime pair,
Claude Code 2.1.280 / `@anthropic-ai/claude-agent-sdk` 0.3.278, and the
permission design in #124, #141, #154, #162 and
[voice-permission.md](voice-permission.md) rests on those measurements. They
describe a live `query()` against an installed binary. The suites are keyless
and offline by rule (`keyless, deterministic`, `AGENTS.md:139-140`), so no test
re-measures them, and nothing in the tree knew which binary a deployment
actually runs. If the binary moved and a measured behaviour stopped holding,
nothing would notice.

## How the binary is located, invoked and updated today

Every line below was read on `origin/main` at `fe5a225` or shown by the command
next to it.

> **2026-09-30 — Implementation context (the problem and binary baseline).**
> The missing version record and mandatory host-binary override describe the
> [original server configuration](https://github.com/schlessera/brain-kit/blob/fe5a225a6f83b775d8180f3f6e9515ca5052e9bb/packages/ui-server/src/config/env.ts)
> and its problem frame, before this record's changes landed. The
> [runtime implementation](https://github.com/schlessera/brain-kit/commit/d33492e9d6680a7cb3c1e8a204aed7183431bc3d)
> added version observation; making the override optional followed in
> [#213](https://github.com/schlessera/brain-kit/commit/5f7dbb5f329634de46e2dfd7f5ff0a5659c1d8e6). The
> [current runtime probe](../../packages/ui-backend-claude/src/runtime-probe.ts)
> and [keyless re-check decision](#2026-09-23--the-re-check-runs-without-credentials-209)
> replace the claimed gaps. The runtime decision still binds. Later corrections
> already embedded in the bullets remain current; the baseline assertions and
> recorded package versions are historical evidence.

- **Located.** `CLAUDE_CODE_PATH` was declared with default
  `/usr/local/bin/claude` and resolved with
  `env.CLAUDE_CODE_PATH || "/usr/local/bin/claude"`. Since #213 it has no
  default (`name: "CLAUDE_CODE_PATH"`,
  `packages/ui-server/src/config/env.ts:606-606`) and is null when unset
  (`claudeCodePath`, `packages/ui-server/src/config/env.ts:1250`). The whole `agent` block is copied into the backend's module
  config (`config: { ...agent }`,
  `packages/ui-server/src/agent/backend.ts:532`), read back as a string
  (`const claudeCodePath`, `packages/ui-backend-claude/src/module.ts:266-270`)
  and handed to the SDK (`backend.claudeCodePath`,
  `packages/ui-backend-claude/src/sdk-options.ts:385`). Because of the `||`
  default the value was never empty, so **the server always overrode the SDK's
  own binary**. The variable is withheld from every subprocess
  (`CLAUDE_CODE_PATH: NONE`,
  `packages/ui-sdk/src/server/subprocess-env.ts:157`), as
  [the container privilege record](https://github.com/schlessera/brain-hosting-template/blob/main/docs/decisions/container-privilege.md) (brain-hosting-template) assigns it.
- **Invoked.** The SDK spawns it. With an exec wrapper configured,
  `spawnClaudeCodeProcess` puts the wrapper in front
  ([historical wrapper header](https://github.com/schlessera/brain-kit/blob/ca1facc1e7086bd2119c260150e9f091e16817f1/packages/ui-backend-claude/src/spawn-wrapper.ts)); without one the SDK
  spawned it directly at this baseline. #1037 subsequently made worker execution
  unconditional; #1808 retired this unused adapter. The optional exec wrapper
  now runs inside the worker (`createWorkerSpawn`,
  `packages/ui-backend-claude/src/worker-spawn.ts:96-366`).
- **Updated.** Nothing in the tree installs, updates, pins or reads the version
  of this binary. The only version probe in the server is for the `brain` CLI
  (`Probe the selected content CLI`,
  `packages/ui-server/src/brain/client.ts:349-479`, called at
  `probeBrainCliVersion(config.brainPath`, `packages/ui-server/src/app.ts:518`).
  `brain doctor` runs `claude mcp list` from `PATH` (`which("claude")`,
  `packages/core/src/cli/commands/doctor.ts:514-526`) — the user's own Claude
  Code on their own machine, to check the MCP registration, not the server's
  binary.
- **Two moving parts.** The SDK is a runtime dependency of
  `@schlessera/brain-backend-claude` at `^0.3.241`
  (`"@anthropic-ai/claude-agent-sdk"`,
  `packages/ui-backend-claude/package.json:49`), resolved by this repo's
  lockfile (`"@anthropic-ai/claude-agent-sdk": [`, `bun.lock:504`): 0.3.278 when
  this record was written, 0.3.280 from 0.37.0, 0.3.283 from 0.38.0.
  The binary at `CLAUDE_CODE_PATH` is whatever the host put there.

### What the SDK already ships

The part that decides this record, found by reading the installed SDK rather
than recalled:

- `pathToClaudeCodeExecutable` is documented as "Uses the built-in executable
  if not specified"
  (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts:1887-1889`).
- The built-in executable is a real Claude Code release, shipped as per-platform
  optional dependencies pinned to the SDK's exact version
  (`optionalDependencies`, `bun.lock:504`, eight
  `claude-agent-sdk-<os>-<arch>[-musl]@0.3.278` entries), each with an integrity
  hash in the lockfile
  (`"@anthropic-ai/claude-agent-sdk-linux-x64": [`,
  `bun.lock:514`). The platform packages are hoisted again now that the
  development-only hygiene research alias and its 0.3.292 pair are gone
  (#2509). The SDK carries a manifest naming the release and a checksum
  per platform (`node_modules/@anthropic-ai/claude-agent-sdk/manifest.json`:
  `"version": "2.1.278"`, `linux-x64` checksum `5c47359…`).
- It is byte-identical to the standalone release. `sha256sum` of the SDK's
  `linux-x64/claude` and of a standalone native install of 2.1.278 both give
  `5c4735937844e84f8a93306e841a5b0e12252909b07870f789b190468da147ab`, the
  manifest's value.
- The two version series move in lockstep. On 2026-09-23 the registry listed
  the same patch numbers for both packages across 0.3.260–0.3.280 and
  2.1.260–2.1.280, with the same gaps (262, 264, 279), and each pair published
  minutes apart (`npm view @anthropic-ai/claude-agent-sdk time`,
  `npm view @anthropic-ai/claude-code time`: 0.3.278 at 01:49:39Z and 2.1.278
  at 01:48:59Z on 2026-09-19; 0.3.280 at 15:51:11Z and 2.1.280 at 15:44:39Z on
  2026-09-22).
- Every turn reports the version that ran. The SDK's `system`/`init` message
  carries `claude_code_version` (`sdk.d.ts:5590`). The Claude backend already
  receives that message and keeps only a status line from it
  (`msg.subtype === "init"`,
  `packages/ui-backend-claude/src/stream-adapter.ts:290-295`).

So the pair the measurements name — 2.1.280 with SDK 0.3.278 — is one the SDK
never ships together. It can only arise when the binary is chosen separately
from the SDK, which the server's default override makes the normal case.

### The live probe

Run on 2026-09-23 on a Linux x64 workstation, from a worktree of `fe5a225`
after `bun install`:

| Command | Reported |
| --- | --- |
| `claude --version` (standalone native install on `PATH`) | `2.1.280 (Claude Code)` |
| `node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --version` | `2.1.278 (Claude Code)` |
| `ls -l ~/.local/share/claude/versions` (the standalone install's own store) | four files, `2.1.270`, `2.1.271`, `2.1.278`, `2.1.280`, modified 2026-09-12, 09-15, 09-21 and 09-22; the `claude` on `PATH` links to `2.1.280` |
| a `query()` under Bun with no `pathToClaudeCodeExecutable`, an empty `HOME` and no credentials, stopped at the first `system`/`init` message | `claude_code_version: "2.1.278"` |
| the same `query()` with `pathToClaudeCodeExecutable` set to the standalone binary | `claude_code_version: "2.1.280"` |
| a `query()` with no `pathToClaudeCodeExecutable` whose `spawnClaudeCodeProcess` records what it is handed and throws a sentinel error | the sentinel reaches the caller; `command` is the absolute path of `node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude`, `args` begin `--output-format stream-json --verbose` |
| `time claude --version` | 0.009 s |

The versions directory shows a host-installed binary that took four versions
in ten days on one workstation. It does not show who or what installed each
one, and it says nothing about how a deployment image installs its binary. The
two `query()` runs show the built-in binary resolves under Bun from this
workspace, and that `init` names the binary actually spawned, not a guess. Both
ran with no credentials and stopped at `init`, so neither made a model call.

## The decision

**Run the SDK's built-in binary. The lockfile is the pin; a version moves only
when the SDK version does, and it reaches a host only when the host rebuilds
from a new lockfile.**

1. `CLAUDE_CODE_PATH` unset means "the SDK's built-in binary". The
   `/usr/local/bin/claude` default goes. Setting it stays supported, as the
   override for a host that deliberately wants a different binary — and the
   version that host runs is then recorded as unmeasured (below).
2. The server knows the version (next section).
3. The measured pair lives in one constant, and a keyless test fails when the
   installed SDK is not the one it names (the section after).

This does not contradict [the container privilege record](https://github.com/schlessera/brain-hosting-template/blob/main/docs/decisions/container-privilege.md)
(brain-hosting-template). Its row for the CLI, `/opt/claude/bin/claude` in "1.
Directory ownership map", asks for a real, root-owned, non-writable file, not a
symlink into a home directory. The built-in binary lives under the
application's own install, which that record already requires to be
root-owned and non-writable at runtime (its `/opt/brain-ui` row). The
invariant holds; only the path changes, and the separate install step becomes
unnecessary.

### Why this one

- **One moving part instead of two.** The measured "pair" collapses to one
  number, because the SDK and its binary are the same release by construction.
  The question "which SDK talks to which CLI" stops being a deployment variable.
- **The version is checkable in this repo.** It is in this repo's lockfile, so
  a test here can read it. A host-installed binary can be pinned too, but the
  pin lives in the host's build file, where no test in this repo can see it or
  compare it with the SDK it has to agree with.
- **Reproducible and reversible.** The lockfile hash pins the bytes; npm versions
  are immutable — a name and version cannot be reused even after an unpublish
  ([npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/)) — so
  rolling back is reverting the lockfile and rebuilding.
- **No new updater.** Nothing runs at boot or on a timer, and nothing needs
  network access at runtime.

### The alternatives, and why each lost

| Mechanism | Failure mode | Why it lost |
| --- | --- | --- |
| **Keep a host-installed binary, pinned** (`claude install <version>` in the image build, bumped by hand) | The pin and the SDK lockfile drift apart in either direction, and nothing checks that they agree. | The runner-up, and what the `CLAUDE_CODE_PATH` override still allows. Lost because it adds a second pin to coordinate, in a file this repo's tests cannot read. |
| **Rebuild on release, installing `latest`** | The version is whatever was newest at build time. Two builds of one commit can differ; a rollback cannot rebuild the old binary. | Not reproducible. |
| **Entrypoint updates before serving** (`claude update`) | Boot needs the network and fails or stalls when the download does; the version changes on a restart with no code change; a partial download at boot. | The executable prefix is immutable at runtime ("Immutable executable prefix" in the container privilege record, brain-hosting-template), so the entrypoint would have to write it; and a version that moves on restart is exactly the invisibility this spike is about. |
| **Sidecar or scheduled updater** | The binary changes under a running server, possibly between two turns of one conversation, with no deploy event to attach a re-check to. | Same immutability conflict, and the worst observability of the set. |
| **`npx`/`bunx` resolution at spawn** | Unless run with `--no-install` against a preinstalled package, a spawn can download (`bunx --help`: "automatically installing into a global shared cache if not installed"), and the resolved version can change between turns; the package cache is a writable place the spawned executable comes from. | Without `--no-install` it makes the registry a runtime dependency. With it, over a preinstalled Claude Code package, it is the pinned host install above plus a resolution step on every turn — still a second pin, and no longer the SDK's binary. |
| **Do nothing** | Today's state: whatever binary the host installs, pinned or not, and nothing in this repo knows which. | The problem this record exists to fix. |

### What this costs

- **Measured Claude Code upgrades arrive at brain-kit's cadence.** A CLI
  version that has been re-probed reaches a deployment when this repo bumps the
  SDK, releases, and the host rebuilds. The two series have published in
  lockstep so far (above), so the delay has been ours rather than upstream's;
  that is observed history, not a promise. A host that needs a fix sooner can
  take it without us — by moving the SDK inside the published range in its own
  lockfile, or by setting `CLAUDE_CODE_PATH` — and runs an unmeasured pair,
  with the warning, until we catch up.
- **Optional dependencies must be installed.** The SDK looks for its platform
  package relative to its own module: on Linux it tries the glibc package
  first and then the musl one, reversed when the runtime reports no glibc, and
  takes the first that exists. It does not fall back to the other if the one it
  found will not launch. When none is installed — `--omit=optional`, or an
  image that copied `node_modules` built for another platform — the query
  fails before spawning with "Native CLI binary for … not found. Reinstall
  @anthropic-ai/claude-agent-sdk without --omit=optional". When one is
  installed but cannot run — a musl binary with no musl loader — it fails with
  "exists but failed to launch". Both strings are in
  `node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs`. The boot probe below
  refuses startup when either failure affects the default backend. Since
  #3817, a failed secondary backend is excluded while the working default
  continues; health reports degraded and authenticated status retains the cause.
- **The published range is still a caret, and that bounds what this repo can
  guarantee.** `@schlessera/brain-backend-claude` depends on `^0.3.241`, and a
  host resolves it in its own lockfile. A host can bump the SDK — and so the
  binary — inside that range without any release of ours, and this repo's CI
  never sees it. What the host gets then is the per-turn record and the boot
  warning below, not a re-measurement. Committing the host lockfile makes the
  version reproducible; it does not make it measured. Whether the published
  package should pin the SDK exactly, which would close this, is out of scope
  for #183 and filed as its own question (#210).
- **Not measured: the CLI's self-updater under the SDK.** Whether a spawned CLI
  tries to update itself was not tested. It cannot change which file the SDK
  spawns — that is an absolute path under a root-owned install — and whatever it
  does, the per-turn version below records what ran.
- **Adopting it moves the version.** The built-in pair at the current lockfile
  is 2.1.278 / 0.3.278, which nobody has measured. The re-check below runs
  before the default changes, not after.

## The server knows the version

**Yes, the pair and not only the CLI, from two sources; and it warns rather
than refuses on a mismatch.**

- **Per turn, from `init`.** `claude_code_version` is recorded on the run the
  turn belongs to, beside the SDK version the backend loaded. The CLI version is
  the binary that actually ran and costs nothing to learn. The SDK version is
  needed too: a host can move the SDK while `CLAUDE_CODE_PATH` holds the CLI
  at the measured version, and then the CLI number alone looks right while the
  pair is one nobody measured.
- **At boot, from the binary a turn would spawn.** The same shape as the
  `brain` CLI probe (`Probe the selected content CLI`,
  `packages/ui-server/src/brain/client.ts:349-350`). The SDK's
  resolver is not exported, so the probe must not re-implement it. The SDK
  resolves the binary when a query is built, and fails there if none is found
  (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs:228`); it then hands
  `{ command, args }` to `spawnClaudeCodeProcess` instead of spawning
  (`sdk.mjs:127`), the seam the [retired spawn wrapper](https://github.com/schlessera/brain-kit/blob/ca1facc1e7086bd2119c260150e9f091e16817f1/packages/ui-backend-claude/src/spawn-wrapper.ts) used
  at this baseline (worker execution replaced it in #1037; #1808 removed it). A probe can
  supply a callback that records what it was handed and throws a sentinel
  error, so no process starts, and must tell that sentinel apart from a
  resolution error. For the native binary `command` is the binary itself. For
  a JavaScript `CLAUDE_CODE_PATH`, `command` is the interpreter and the script
  path leads `args`, so the probe keeps every argument up to the session
  arguments and replaces only those with `--version`. It then runs that through
  the same exec wrapper and environment a turn uses, so a binary the agent's
  uid cannot execute fails here and not on the first turn.
- **What boot does with the answer.** A missing binary, or one that will not
  run `--version`: **refuse the default backend at boot; exclude a secondary
  backend and report degraded health** (#3817). Explicit incompatible version
  requirements receive the same containment; that backend never executes.
  A pair other than the measured one: one
  warning naming both pairs, and boot continues. A clean `--version` shows the
  binary launches, not that a session works; the first turn's `init` is the
  first proof of that.
- **Where it shows.** `/api/status`, which is behind the auth guard and already
  reports the source commit (`Operational status`,
  `packages/ui-server/src/routes/health.ts:73-91`), and the run record. Not
  `/api/health`: it is public and deliberately carries no version
  (`Public liveness probe`, `health.ts:19-21`). Not `brain doctor`: it runs on
  the user's machine against a different binary.

Why warn rather than refuse an unmeasured pair, given that what was measured is
a permission boundary:

- **A refusal would not buy what it appears to.** The measured version is not
  known-safe either: the list of mechanisms that skip `canUseTool` is what has
  been measured, not a closed set (`AT LEAST three`,
  `permission-hooks.ts:257-260`). A version gate would separate "probed" from "not
  probed", not "safe" from "unsafe", and it would say the second thing to
  whoever reads it.
- **It would block the path a CLI fix takes.** The built-in binary moves only
  when somebody changes a lockfile, which is deliberate. One reason to do that,
  or to set `CLAUDE_CODE_PATH`, ahead of a brain-kit release is a CLI security
  fix, and a refusal would stop exactly that deployment. A `CLAUDE_CODE_PATH`
  binary is different: the variable names a path, not a version, so the file
  behind it can be replaced or updated with nothing in the server's
  configuration changing. Warning rather than refusing accepts that too; the
  per-turn record is what shows it happened.
- **The control belongs where the version is chosen.** In this repo that is the
  guard test below, which does fail. For a published consumer it is the
  exact-pin question (#210). A boot gate is the wrong place to make up for
  either.

This is a judgement against `ROADMAP.md`'s "fail closed on exposure", and it is
recorded as one. That rule refuses a configuration known to be exposed; an
unmeasured runtime is unknown rather than known-exposed. If a probe ever finds a
version that re-opens a measured bypass, refusing that version is a refusal for
a known fact, which the rule does cover — and the issue to build it gets filed
then. Nothing needs refusing today.

Whether the run-record field reaches a documented `--json` or `/api/activity`
envelope is for the follow-up to settle, and if it does it is a `CONTRACT:`
change there.

## Re-checking a measured behaviour when the version moves

The measured pair moves into one exported constant in
`@schlessera/brain-backend-claude`. Every live site below cites the constant by
name instead of repeating the numbers. Two mechanisms hang off it:

- **A keyless guard test** fails when the SDK the backend actually imports is
  not the one the constant names. It locates that SDK by resolving the backend's
  own import, then reads `package.json` and `manifest.json` from the directory
  beside the resolved entry, by filesystem path. Neither is an exported package
  subpath (`node_modules/@anthropic-ai/claude-agent-sdk/package.json:6-29`): Bun
  lets `package.json` be imported anyway and Node does not, and `manifest.json`
  fails in both. A path hard-coded to the root `node_modules` could read a
  different copy from the one the backend loads. CI installs with
  `--frozen-lockfile` (`bun install --frozen-lockfile`,
  `.github/workflows/ci.yml:53`), so the guard compares the lockfile-installed pair.
  This fast version guard remains an affected automatic check under
  [the current CI policy](ci-utility.md); changing the SDK requires fresh local
  runtime measurements before updating the constant. It needs no key and no
  network, so it is allowed
  (`keyless, deterministic`, `AGENTS.md:139-140`). It is the only automatic check
  this has.
- **A committed probe**, run by hand with credentials, replays the measurements
  with real `query()` calls and writes the SDK version, the `init`-reported CLI
  version, the date and each result as JSON. It is not in CI, by the keyless
  rule. The PR that bumps the constant carries its output. The precedent for a
  committed, hand-run measurement is `scripts/measure-show-block-server.ts`.
  Until now these probes were run ad hoc and described in PR bodies (#141,
  #154).

A probe that can report success without observing anything is worse than none,
so it holds itself to these rules:

- **Every result needs its own control in the same harness, and the control
  depends on the property.** Every case first needs the model to have requested
  the tool under test and the hooks and callback it involves to have been seen
  firing or not firing as the case expects. Then:
  - *a bypass* (the tool runs without `canUseTool`): the control is the same
    call with the `ask` registered, where the callback must be consulted;
  - *an override* (the `ask`, or an in-process `deny`, stops it): the control
    is the same call without the overriding hook, where the tool must run;
  - *not a bypass* (`touch <path>`, `permissions.allow`,
    `defaultMode: "bypassPermissions"`): the observation is that the callback
    was consulted, and the control is an allowing callback, under which the
    tool must run.

  Anything else — no tool request, an auth or `init` failure, a hook that never
  fired — is **inconclusive**, and an inconclusive case fails the probe.
- **Both command shapes, as #154 learned.** The classifier case runs `echo hi`
  and `touch <path>` in the same harness; one probe command proves nothing
  about another.
- **Composition, not only parts.** The enforcement hook's `ask` must leave
  another hook's `updatedInput` intact (`An explicit "ask" beats all three`,
  `permission-hooks.ts:284-286`; `(e) a hook's`,
  `allowlist-enforcement.test.ts:18-21`). That is its own case: a rewrite, an
  `ask` and a `canUseTool` decision in one call, asserting the input the
  callback saw and the input that executed.

What the guard and the probe do not cover, stated so nobody reads more into
them:

- The guard reads metadata. It does not prove a platform binary is installed,
  launchable, or byte-for-byte the release the manifest names; the boot probe
  covers the first two.
- A host that sets `CLAUDE_CODE_PATH`, or resolves a different SDK in its own
  lockfile, passes this repo's guard whatever it runs. The per-turn record and
  the boot warning, both of which compare the pair, are what it gets.
- Nothing stops a constant being bumped without a fresh probe. The PR carrying
  the probe's output is a review rule, not a check.

### The sites

The issue named four. There are seven places whose truth depends on the
runtime on `fe5a225` — five naming the pair, one (D44) naming only the SDK, one
restating the behaviour with no version — plus historical anchors that are
deliberately left alone. D44's CLI version was not recorded, so it is unknown
until re-measured.

| Site | What it asserts | Re-checked by |
| --- | --- | --- |
| `DO NOT WEAKEN THIS INTO A FALLTHROUGH`, `packages/ui-backend-claude/src/permission-hooks.ts:256-288` | Three things admit a tool before `canUseTool` — the safe-command classifier (`echo hi` with an empty allowlist), a built-in tool's own check (`ToolSearch`), a project-settings `PreToolUse` hook returning `allow` — and an explicit `ask` beats all three. `permissions.allow` rules and `defaultMode: "bypassPermissions"` do not bypass. | Probe cases for each of the three, each with and without the `ask`, plus the two negative controls. |
| `Both hooks exist to rewrite`, `packages/ui-backend-claude/src/input-rewrite-hooks.ts:7-14` | A hook's `updatedInput` applies with no decision, and the permission path sees the rewritten input. | Probe case: rewrite with no decision; assert the executed input and the `canUseTool` input. |
| `The runtime precedence modelled by`, `packages/ui-backend-claude/tests/allowlist-enforcement.test.ts:11-20` | The precedence `runToolCall` models, (a)–(e). The test cannot re-measure it. | The cases above plus the composition case. A changed result changes the model in the test in the same PR. |
| `the one answer that beats`, `packages/ui-backend-claude/tests/no-grant-surface.test.ts:13-18` | The same three opinions, and that `ask` is what forces the decision. | Same probe cases. |
| `That third vector is stated here`, `docs/decisions/voice-permission.md:676-702` | An in-process `deny` beats a project-settings `allow`. | Probe case: settings `allow` against in-process `deny`, with the positive control of the settings hook alone running the tool. |
| `Three measured examples from the Claude SDK`, `docs/extending/agent-backends.md:302-315` | The same three mechanisms and the `ask`, restated for backend authors with no version attached. | Updated in the same PR as the constant whenever a probe result changes. |

| `createSdkMcpServer({ alwaysLoad: true })`, `docs/decisions/design-kit/tool-loading.md:21-44` (D44) | Two different kinds of claim. That `createSdkMcpServer({ alwaysLoad })` stamps `_meta["anthropic/alwaysLoad"]` is SDK behaviour, asserted keylessly by `"anthropic/alwaysLoad"`, `packages/ui-backend-claude/tests/sdk-options-mcp.test.ts:82` and `every bridge tool ships ALWAYS LOADED`, `tests/bridge-tools.test.ts:782-797` and `the same tool registered without the flag`, `tests/bridge-tools.test.ts:799-814`. That the CLI honours the stamp, and that first-frame latency did not move, is CLI behaviour. | The SDK half by the existing tests. The CLI half needs a live run of both arms — stamp set and unset — on the new pair, recording the pair from `init` and observing whether the bridge tools reached the model undeferred. `scripts/measure-show-block.ts` can run either arm (with and without `--always-load`; `ALWAYS_LOAD`, `scripts/measure-show-block.ts:304,369`), but it records no version and nothing in it compares the two arms or checks deferral, so it does not re-check this as it stands. Extending it is part of #209. `--tokens` prices schemas through the API and never runs the CLI, so it re-checks nothing here. |

> **2026-09-30 — Implementation context (D44's harness gap in the sites table).**
> The [old harness](https://github.com/schlessera/brain-kit/blob/af2affb2e939cc39446abeaccc704b617d9e6fd7/scripts/measure-show-block.ts#L304-L369)
> lacked runtime recording and an arm comparison. The
> [#209 implementation](https://github.com/schlessera/brain-kit/commit/e08a3ba172307f86bb0e9785414c84d99147ddc9)
> added both and a keyless CLI case. The
> [re-check decision below](#2026-09-23--the-re-check-runs-without-credentials-209)
> is the current guidance; the row and its opening unknown-version claim describe
> the pre-#209 harness. Live-model rate and latency measurements remain separate.

Historical anchors, **not** re-checked because they describe what was true when
a record was written, not what the code relies on now: `Claude Agent SDK 0.3.241 typings`,
`docs/decisions/agent-observability.md:128` (SDK 0.3.241 typings). The
container privilege record's own version anchors moved with it to
brain-hosting-template.

None of the live sites is accepted as unverifiable. What stays unverifiable is
the absence of a *fourth* mechanism — `AT LEAST three`,
`permission-hooks.ts:257-260` already says three is what has been measured, not a
closed set — and no probe can close that.

## Where the work goes

| Repository | What |
| --- | --- |
| brain-kit | #209: the measured-runtime constant, the guard test and the probe. #211: the per-turn version record and the boot probe. #213: `CLAUDE_CODE_PATH` unset runs the built-in binary, after both. #210: whether to pin the SDK exactly — a question, not yet a task. |
| brain-hosting-template | [brain-hosting-template#1](https://github.com/schlessera/brain-hosting-template/issues/1): the image installs no separate Claude Code, commits its lockfile, installs optional dependencies for the image's libc, and rebuilds when the lockfile moves. That rebuild is the update mechanism. |
| Each deployment | Applying the release, and removing any deployment-specific Claude Code install or `CLAUDE_CODE_PATH` setting. Tracked by the deployment; not restated here. |

## 2026-09-23 — Subscription billing and authentication

**Requirement (maintainer, 2026-09-23).** Claude turns run on **subscription**
billing, not API billing, and the subscription account has a reliable way to
log in and back in. This binds the decision above: a runtime that cannot meet
it is not an acceptable runtime, whatever else it does. The sections above did
not cover auth or billing. This one does, and it is added rather than edited
into them.

### How the subscription authenticates today

> **2026-09-30 — Implementation context (the credential/profile baseline).**
> The ambient-key pass-through, billing classification and API-key-first roster
> below describe the pre-#253 implementation. The original
> [profile environment](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/ui-backend-claude/src/sdk-options.ts#L85),
> [billing classification](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/ui-backend-claude/src/module.ts#L226-L234)
> and [model-discovery precedence](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/ui-backend-claude/src/model-discovery.ts#L86-L104)
> preserve that evidence. The
> [#253 implementation](https://github.com/schlessera/brain-kit/commit/af2affb2e939cc39446abeaccc704b617d9e6fd7)
> clears API credentials for credential-free subscription profiles and prefers
> the subscription token for discovery; declared API profiles remain explicit.
> [The subscription rules below](#what-binds) still bind. The later billing corrections
> in the original bullet are preserved, and the hosting table's counterpart
> correction is [brain-hosting-template#8](https://github.com/schlessera/brain-hosting-template/issues/8).

- **The credential is one environment variable.** `CLAUDE_CODE_OAUTH_TOKEN` is
  declared at `name: "CLAUDE_CODE_OAUTH_TOKEN"`, `packages/ui-backend-claude/src/config/env.ts:91-95` and admitted
  to every subprocess audience (`CLAUDE_CODE_OAUTH_TOKEN: ALL`, `packages/ui-sdk/src/server/subprocess-env.ts:84`).
  `ANTHROPIC_API_KEY` is admitted to the agent and brain-CLI audiences
  (`ANTHROPIC_API_KEY: AGENT_AND_BRAIN_CLI`, `subprocess-env.ts:85`). The container privilege record's
  environment table (brain-hosting-template) keeps both.
- **The default profile passes both through.** The built-in `claude` profile
  declares no credential (`DEFAULT_PROFILES`, `packages/ui-backend-claude/src/profiles.ts:139-141`).
  A turn's environment is the filtered agent environment plus the profile's
  additions (`export function turnEnv`, `packages/ui-backend-claude/src/sdk-options.ts:86-92`,
  `envSnapshot`, `packages/ui-backend-claude/src/config/env.ts:201-209`), handed to the SDK
  whole (`sdkOptions.env = childEnv`, `sdk-options.ts:514`). A declared bearer-token profile clears both
  ambient credentials (`input.authTokenEnv !== undefined`, `profiles.ts:116-122`); a declared API-key profile sets
  the key on purpose (`input.apiKeyEnv !== undefined`, `profiles.ts:123-125`).
- **Billing originally relied on ambient credential classification.** The
  server assumed API credentials won over OAuth. #253 made credential-free
  turns clear the API key and enforce subscription auth, so the backend
  stopped consulting that classification; #289 removed the server's unread
  `ambientBilling` config field. #293 removes the last environment fallback
  from non-session rollups and deletes its resolver. Missing/invalid recorded
  billing now stays unknown for every origin; server credentials and an
  observed runtime version cannot establish a child's billing. The recorded
  root-span attribute is the source of truth
  (`const attrBilling`, `packages/ui-server/src/activity/store.ts:566-567`);
  [cost-tracking.md](cost-tracking.md#recorded-billing-is-the-rollup-source-of-truth-293)
  records the 2026-09-30 ruling and frozen-history semantics.
- **Model discovery prefers the API key** and describes that as "mirroring the
  Agent SDK" (`name: "ANTHROPIC_API_KEY"`, `packages/ui-backend-claude/src/config/env.ts:83-87`,
  `function authHeaders`, `packages/ui-backend-claude/src/model-discovery.ts:86-104`). A 401 there
  becomes an empty roster, silently (`4xx is terminal`, `model-discovery.ts:148-149`).

### The precedence, measured

Run on 2026-09-23 against the SDK's bundled Claude Code 2.1.278 and a host
install of 2.1.280, with the same results on both. Each run was a `query()`
with an empty `HOME` and `CLAUDE_CONFIG_DIR`, bogus credentials of the right
shape, and `ANTHROPIC_BASE_URL` pointed at a loopback HTTP server that logs
request headers and answers 401. No request left the machine, so nothing was
billed. A second set of runs without the loopback server sent the same bogus
credentials to the real API. They got 401s and recorded the same
`apiKeySource`/`tokenSource` values, but a 401 cannot show which credential
was sent. The header column comes from the loopback runs only. Nothing in the
binary was found that picks the credential differently for a non-default base
URL. That is a static reading, not a wire observation against the real
endpoint.

| Credentials in the CLI's environment | `init.apiKeySource` | `accountInfo().tokenSource` | What `/v1/messages` carried |
| --- | --- | --- | --- |
| OAuth token only | `none` | `CLAUDE_CODE_OAUTH_TOKEN` | `Authorization: Bearer sk-ant-oat01-…` plus the OAuth beta header |
| API key only | `ANTHROPIC_API_KEY` | `none` | `x-api-key` |
| **Both** | **`ANTHROPIC_API_KEY`** | `CLAUDE_CODE_OAUTH_TOKEN` | **`x-api-key` only** |
| Neither | `none` | `none` | no request; the turn ends "Not logged in · Please run /login" |

**The API key silently wins.** With both present the OAuth token is not sent at
all, and nothing warns: `accountInfo()` still reports the OAuth token as the
token source. Only `apiKeySource` shows it. So an `ANTHROPIC_API_KEY` that
reaches the CLI for any reason moves every default-profile chat turn to API
billing. The tree gives it reasons to be set: the core CLI's `anthropic-haiku`
completion provider reads it (`"anthropic-haiku": { keyEnv: ANTHROPIC_KEY_ENV`, `packages/core/src/lib/registry.ts:56`), and so does
model discovery. The cost record then says `api`, which is accurate
bookkeeping of the thing the requirement forbids. Chat is not the only path.
The core CLI's Claude runners, which `brain sync` uses under cron, spawn
`claude` with the inherited environment
(`Bun.spawn(args`, `packages/core/src/providers/agents/cli-runners.ts:37-43`; `Bun.spawn([...CLAUDE_BASE_ARGS`, `cli-runners.ts:66-72`), and that
environment admits the API key (`ANTHROPIC_API_KEY: AGENT_AND_BRAIN_CLI`, `subprocess-env.ts:85`).

> **2026-09-30 — Implementation context (the core runner paragraph above).**
> The [old Claude runners](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/core/src/providers/agents/cli-runners.ts#L37-L72)
> inherited the ambient key. [#253](https://github.com/schlessera/brain-kit/commit/af2affb2e939cc39446abeaccc704b617d9e6fd7)
> replaced that path with cleared API credentials and a handshake check before
> releasing the prompt, as the [current runners](../../packages/core/src/providers/agents/cli-runners.ts)
> show. The measured binary precedence above remains evidence for that policy,
> not a claim that current runners pass the key through.

The SDK's bundled binary honours `CLAUDE_CODE_OAUTH_TOKEN` exactly as the host
install does, in every row above. The runtime decision does not change how the
subscription authenticates.

### What the token is, and how it fails

- **Lifetime.** `claude setup-token` asks for an inference-only token
  (`scope=user:inference` in its authorize URL) with a lifetime of 31536000 s by
  default. The binary's OAuth module has `var vV=31536000`, and the login flow
  passes `expiresIn: N==="setup-token" ? W ?? vV : void 0`. The CLI says
  "valid for 1 year".
- **An invalid token.** Measured with a bogus token. An expired or revoked real
  token was not available to test, so treat that case as unmeasured; it is
  expected to take the same path, but that is an inference. What the bogus token
  produced: two `api_retry` messages with status 401 and `authentication_failed`,
  then an `assistant` message with `error: "authentication_failed"` and the text
  "Failed to authenticate. API Error: 401 OAuth access token is invalid.", then
  a `result` with **`subtype: "success"`** and `is_error: true`. The adapter
  branched on `subtype` alone, so an auth failure reached the client as a
  successful turn with no text. That was #191's failure, and an auth failure is
  one of its cases. Since #575 the adapter reads `is_error` on either subtype
  (`msg.subtype === "success" && !msg.is_error`,
  `packages/ui-backend-claude/src/stream-adapter.ts:248`) and ends the turn on a
  `failure` carrying the class, the status and this text.
- **`claude auth status` cannot detect it.** It reported `loggedIn: true`,
  `authMethod: "oauth_token"` for a bogus token, so it checks for presence, not
  validity.
- ~~**Logging in needed a TTY in the one run without one.** On 2.1.278 with stdin
  from `/dev/null`, `setup-token` printed nothing until it was killed at 20 s. Under a pseudo-terminal it
  prints an authorize URL and a "Paste code here if prompted" prompt. The
  redirect is a manual code page, so the browser can be on a different machine
  from the host.~~
- ~~**It can complete with nobody at the keyboard.** Under a pseudo-terminal on
  a workstation whose browser was already signed in, the flow opened that
  browser, completed, and printed a real 1-year token. That probe minted a live
  credential; it was reported for revocation, and nobody should repeat it.
  Probes of the login flow must run where no signed-in browser can be reached.~~

  **Corrected 2026-09-23.** Both bullets above got the flow wrong, and the
  second was false. There were two `setup-token` runs, both on 2.1.278, each
  with an empty temporary `HOME`:

  1. **Without a TTY** (stdin from `/dev/null`, killed at 20 s). It printed
     nothing to the terminal, but it was not inert. It opened the host's
     browser at the authorize page and started a local callback listener on
     an ephemeral port. The account holder approved in the browser. The
     browser was then redirected to `http://localhost:<port>/callback?code=…&state=…`,
     which did not load. The run had been killed at 20 s; which of that or the
     host's network set-up stopped the callback was not established. No token
     resulted.
  2. **Under a pseudo-terminal.** It opened the browser again and also printed
     the manual authorize URL with a "Paste code here if prompted" prompt. The
     account holder approved this one too; the flow completed and printed a
     real token. That token has been revoked.

  So the flow has two completion paths, and **both need the signed-in account
  holder to approve in a browser** — neither completes on its own. The
  automatic path redirects to the CLI's local callback listener, so it
  completes only while that process is running and only if the browser can
  reach it. Without port forwarding, a browser outside the host's network
  namespace (a WSL host browser, a container, a headless server) or on another
  machine cannot. The manual path — the
  printed URL, whose redirect goes to a code page, and the code pasted back
  into the CLI's prompt — works across machines, but it needs an interactive
  terminal to paste into. Probes of the login flow are credential-minting
  actions and are not run by agents.
- **Rotation is a restart.** The token lives in the environment, so replacing
  it means changing the host's secret and restarting. `claude auth login`
  (subscription by default, `--console` for API billing) stores refreshable
  credentials under `CLAUDE_CONFIG_DIR` instead. That path was not measured
  here.

### What binds

1. **An ambient credential never bills an API key.** A Claude profile that
   declares no credential must never send an API-authenticated inference
   request. With no usable subscription login the turn fails as an auth
   failure; it does not fall back to an API key. API billing happens only
   through a profile that declares `apiKeyEnv` or `authTokenEnv`. A host that
   today bills an ambient API key on purpose has to declare that profile.

   Clearing `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` from the CLI's
   environment is necessary, whether or not a subscription credential is
   present. It is not sufficient: the CLI also takes an API key from an
   `apiKeyHelper` in settings — the backend loads the brain repo's project
   settings (`settingSources: ["project"]`, `sdk-options.ts:438`) — and from a stored Console login, reported
   as `/login managed key` (`sdk.d.ts:5585`). So the turn has to check which
   credential the CLI selected **before the prompt is sent**, and end the turn
   if it is not a subscription. The check reads the account from the SDK's
   `initialize` handshake — `accountInfo()` or `initializationResult()`, whose
   `AccountInfo` carries `apiKeySource`, `tokenSource` and `subscriptionType`
   (`sdk.d.ts:23`). The `system`/`init` event is too late: the CLI builds it
   while processing the first user message. In streaming-input mode the prompt
   iterable yields only after the handshake check passes. That this holds on the
   production start and resume paths is for #253's test to show, not assumed
   here.

   The handshake is not enough on its own either. The binary reports an
   `apiKeyHelper` source only once the helper has produced a value; a helper
   that has not run yet leaves `apiKeySource` absent while the request path
   still switches to the helper's key. That was read from the binary's source,
   not reproduced on the wire. So an `apiKeyHelper` in effect is itself grounds
   to refuse: the backend neutralises it or ends the turn before releasing the
   prompt, rather than trusting an absent source.

   The same rule covers the core CLI's Claude runners. Legitimate non-inference
   users of an Anthropic key, such as the core CLI's `anthropic-haiku`
   completions, have to keep working under a separately named key. The
   provider can already read one
   (`const apiKeyEnv`, `packages/core/src/providers/completions/anthropic.ts:65`),
   but nothing public reaches that option: the `completions` config schema
   admits only `provider` and `fallback`
   (`completions: z`, `packages/core/src/lib/config.ts:166-171`), and the registry
   builds the provider with no options
   (`"anthropic-haiku": () => anthropicCompletions()`, `packages/core/src/lib/registry.ts:40`).
   A supported route to name that key is part of the work. Tracked in #253.

   > **2026-09-30 — Implementation context (rule 1's completion-config gap).**
   > The [old schema](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/core/src/lib/config.ts#L166-L171)
   > and [provider registry](https://github.com/schlessera/brain-kit/blob/bcb16c73e68ed95f5453e88c6f38ffcb9bb97dca/packages/core/src/lib/registry.ts#L40)
   > had no public key-name route. [#253](https://github.com/schlessera/brain-kit/commit/af2affb2e939cc39446abeaccc704b617d9e6fd7)
   > added `completions.apiKeyEnv` and `fallbackApiKeyEnv` and passes them through
   > the [current registry](../../packages/core/src/lib/registry.ts). That
   > implements rule 1; the missing-route claim is historical.

2. **The billing mode in effect is observed per turn, and checked against the
   profile's policy.** The run records `init.apiKeySource` and the
   `accountInfo()` fields (`tokenSource`, `subscriptionType`, `apiProvider`).
   These show which credential the CLI selected. They do not prove the server
   billed it that way, or that it authenticated. The derivation:
   - `apiKeySource: "none"` with `tokenSource: "CLAUDE_CODE_OAUTH_TOKEN"` (or
     its file-descriptor variant) is a subscription token.
   - `apiKeySource: "none"` with a `subscriptionType` of `Claude Pro`,
     `Claude Max`, `Claude Team` or `Claude Enterprise` is a stored subscription
     login. The binary omits `tokenSource` for that case, and its subscription
     label falls back to `Claude API` when the tier is unknown. Both were read
     from its account-info functions, not measured end to end, so any other
     label counts as unknown.
   - `ANTHROPIC_API_KEY`, `apiKeyHelper` or `/login managed key` is API.
   - `apiKeySource: "none"` with `tokenSource: "ANTHROPIC_AUTH_TOKEN"` is a
     bearer token, i.e. a declared `authTokenEnv` profile. It is API billing
     through a declared route, and the profile's policy allows it.
   - Anything else is **unknown**.

   On the handshake's `AccountInfo`, `apiKeySource` is omitted rather than
   `none` when no key has been produced. The derivation treats the two the same
   for observation, but not as authorisation (rule 1).
   `apiKeySource` alone is not enough, because it also reads `none` when nothing
   is logged in. The check that matters compares the observation with what the
   profile requires — subscription for a credential-free profile — not with
   `classifyBilling`, since both can regress together. A mismatch flags the run
   and logs a warning. Tracked in #211.
3. **An auth failure is its own outcome.** `authentication_failed` (and the
   other account classes the SDK names — `oauth_org_not_allowed`,
   `account_on_hold`, `billing_error`; `sdk.d.ts:3484`) ends a turn as a
   distinct error class carrying a re-login instruction, never as success and
   never as a generic error. The terminal-frame work is #191. The
   per-turn record is #211. A 401 from model discovery is logged as an auth
   failure rather than becoming an empty roster.
4. **A keyless test proves which credential is sent.** The loopback-server
   probe above needs no key and no network, so it can be a test. It spawns the
   real binary the lockfile installs and asserts the header, and it runs in CI
   (#253 for the rule, #213 for the binary switch).
5. **There is a login and re-login procedure that has been run on a headless
   host.** Which mechanism was a maintainer decision with three live options,
   filed as #254. The ruling (2026-09-23) is the off-host token: `setup-token`
   on a machine with a browser, the token in the host's secret store, a
   redeploy, and a yearly rotation. A server-driven login through Settings and
   `claude auth login` credentials in `CLAUDE_CONFIG_DIR` were not taken. The
   procedure is `docs/hosting/README.md`, "Claude subscription login". The
   server's part: the operator records the mint date
   (`BRAIN_UI_CLAUDE_TOKEN_MINTED_AT`), the server warns from 30 days before
   the measured one-year expiry, and `/api/status` shows when the token last
   worked. Since #3817 an invalid mint date is an explicit "expiry unknown:
   invalid mint date" warning in owner status and logs, with the cause retained
   in operational settings. It does not refuse boot or silently disable the
   warning. Correcting the configured date restores estimation on the next
   start; authentication itself is unchanged. Every auth failure also becomes an instruction: `relogin` for a
   rejected token, `check_account` for an account the token cannot fix, and
   `check_config` for a turn the backend refused before sending it. A keyless
   test rehearses the rotation on a headless host.

The follow-up issues from the first half of this record gained acceptance
criteria so none of them can regress this: #209's probe covers the precedence
rows, #211 records the billing source, #213 proves the bundled binary sends
the OAuth token and not an API key, and brain-hosting-template#1 fixes the
environment contract and checks a built image's first turn reports
subscription.

## 2026-09-23 — The re-check runs without credentials (#209)

**Correction to "Re-checking a measured behaviour when the version moves".**
That section planned a probe "run by hand with credentials" and ruled it out of
CI under the keyless rule. The probe as built needs neither. Every behaviour
it measures is the CLI's own permission precedence — which hook, rule or
callback admits a tool call the model asked for — and none of it depends on
what a real model would choose to ask. So `scripts/measure-claude-runtime.ts`
runs the real CLI the lockfile installs against a scripted Messages API on
loopback, which plays one planned tool call per turn, with bogus
credentials. Nothing leaves the machine.

What that changes and what it does not:

- **The sites table stands, with one row resolved.** Each live site cites
  `MEASURED_RUNTIME` (`@schlessera/brain-backend-claude`). Every row has a case
  in the probe, including the composition case and the credential-precedence
  rows from the section above. D44's CLI half is now a keyless case
  (`d44-always-load-reaches-the-model`). Its latency and rate halves still
  need a live model, through `scripts/measure-show-block.ts --both-arms`,
  which now records the runtime per turn. The table's description of that
  harness is the state before #209.
- **The measured pair moved.** The probe passed on Claude Code 2.1.278 /
  `@anthropic-ai/claude-agent-sdk` 0.3.278, the pair the lockfile ships. The
  earlier measurements named 2.1.280 / 0.3.278, a pair the SDK never ships
  together.
- **What a scripted model cannot show.** Model choice, latency and call rates.
  It also cannot show any behaviour the CLI gates on a first-party base URL.
  Tool search is one — the probe turns it on explicitly for its cases — and the
  auto-mode classifier's headers are another. None of the measured cases uses
  auto mode.
- **Runtime execution (#284; hosted again under #1326).** Selected hosted
  proof and optional `bun run check:pr --full` run the real probe under
  [the current CI policy](ci-utility.md), inside
  a network namespace that holds nothing but loopback: nothing but loopback is
  reachable, so every case passing there shows the probe needs no network. It
  does not audit connection attempts, so a background request that fails
  quietly would not fail a case. A failed or inconclusive case fails
  the selected proof; its JSON report remains available for review.

## 2026-09-30 — CI returns to GitHub Actions (#618)

The `claude-runtime-probe` job now runs only from
`.github/workflows/ci.yml`. The Depot workflow was removed when CI returned to
GitHub Actions so agents can inspect failed checks through GitHub's log
surfaces. This supersedes the workflow location above; the keyless probe and
its network namespace remain the same. The migration findings and verification
are recorded in #618.

## 2026-10-04 — CI moves to Depot with CLI observability (#983)

The maintainer requested Depot CI again, with `depot` instructions for agents
to monitor runs and inspect failures. The current CI workflow is migrated from
the latest main, including its newer runtime and packaging gates, rather than
restoring the historical Depot copy. `.depot/workflows/ci.yml` becomes the
authoritative workflow for the unchanged keyless runtime probe. AGENTS.md
documents status, diagnosis, attempt logs and artifact downloads. Project sync
retains GitHub Actions because Depot CI does not support issue events and Depot
Actions runners cannot serve a personal-account repository. This supersedes
the provider choice in #618; it does not alter the probe or its isolation.

## 2026-10-05 — Fork pull requests fall back to GitHub Actions (#988)

Depot CI does not run pull request workflows triggered from forks; its
compatibility page lists that support as planned. The maintainer chose
(2026-10-04) to run the complete CI and contract gates for fork PRs on GitHub
Actions, from the contributor's own PR. Depot keeps same-repository PRs and
pushes to main, and project sync keeps its separate exception above.

- **One definition.** `.depot/workflows/` stays the only place a gate is
  written. `scripts/fork-ci-adapters.ts` generates
  `.github/workflows/fork-ci.yml` and `fork-contract.yml` from it, keeping its
  comments and layout. The adaptations are enumerated in that script's header
  and nowhere else: a `pull_request` trigger only, fork-only job routes,
  `fork / <job>` check names, GitHub-hosted runner labels and
  `persist-credentials: false` on every checkout. A source shape without a
  rule (another trigger, runner, job permission or a `secrets.` reference)
  refuses generation. `tests/fork-ci-adapters.test.ts` parses both files and
  requires every job, step, command, matrix, container, environment, timeout
  and artifact to match once those adaptations are undone. `bun run lint`
  fails on a stale adapter.
- **Routing.** Each Depot job runs only for a push, a local `api` run or a PR
  whose head repository is this one (`DEPOT_ROUTE`). Each adapter job runs only
  for a PR from another repository (`FORK_ROUTE`). The test evaluates both
  routes against fork, same-repository, deleted-fork, push and `api` events
  and requires exactly one provider per job, so Depot stays off fork PRs even
  once it starts receiving them. On a same-repository PR the adapter's jobs
  are skipped. Their `fork / ` names cannot satisfy a requirement written for
  Depot's `CI / <job>` checks.
- **Fork context.** The adapters run under ordinary `pull_request` with
  `contents: read`, on GitHub-hosted runners, with no secret, write token or
  persisted checkout credential, and never through `pull_request_target` or
  `workflow_run`. Artifacts are diagnostics for a human, never input to a
  privileged follow-up. The contract gate still checks the PR's head against
  its base, and reads the title and labels only from environment values. The
  test runs the emitted contract step with a hostile title and labels.
- **Approval.** GitHub may hold a first-time contributor's run until a
  maintainer approves it. A held run has not passed.

Retiring the fallback needs verified native Depot fork behaviour and a new
entry here. A provider roadmap claim alone does not change the routing.

## 2026-10-09 — GitHub Actions is the sole provider (#1320)

The maintainer requested moving the current Depot definitions back to GitHub
Actions after making the repository public. The [provider decision](github-actions-ci.md)
supersedes the #983 and #988 routing/location rules above. The current metadata,
affected fast verification, complete packaging probes and contract checks live
in `.github/workflows/`; the separate fork adapters and active Depot definitions
are removed. Fork execution retains its read-only token, nonpersisted checkout
credentials and environment-only handling of hostile metadata. The unchanged
keyless runtime probes and complete browser/endurance proof remain required
locally under [the CI utility policy](ci-utility.md).

## 2026-09-30 — What a sync ran is observed per run, not probed (#290)

"The server knows the version" left open whether the per-run record reaches a
documented `--json` envelope. For chat it is the root span; for `brain sync`
it now is both. Chat's version never said what a sync ran: the core CLI
resolves its own `claude` (`claudeCommand`), and a host can hold two
installations.

- **Observed from the session that ran.** The core Claude runner reads the
  Claude Code session's `system`/`init` event and passes `claude_code_version`
  to the runner's `onRuntime` callback the moment it arrives
  (`if (!sawInit`, `packages/core/src/providers/agents/cli-runners.ts:191-198`).
  A run that fails after `init` has already reported it. A refused run never
  reaches `init` and reports nothing. The other built-in runners do not
  report, and neither does anything else: no boot probe, no lockfile, no
  ambient binary fills a gap.
- **Unknown stays unknown.** `brain sync --json` says `runtime: null` when the
  agent reported nothing and `version: null` when it named itself without one
  (see [deterministic-sync.md](deterministic-sync.md), "Bare `brain sync
  --json` prints one result").
- **Recorded on the run it belongs to, in chat's representation.** Both
  scheduling paths write `brain.runtime.name`/`version` on the sync run's own
  root span, plus `brain.sync.agent` (`not-invoked`, `invoked`, or `unknown`
  for a result that could not be read), from that run's result only
  (`syncActivityAttrs`, `packages/ui-server/src/brain/sync-result.ts:108-124`).
  A run that invoked no agent, or whose agent reported no version, writes no
  version, so it cannot appear to carry an older run's.
- **Status shows the latest run apart from the last observation.**
  `/api/status` reads the activity store, because the cron wrapper is another
  process (`readSyncRuntime`,
  `packages/ui-server/src/activity/sync-runtime.ts:83-123`).
  `runtime.sync.latest` is the latest sync run and only what it recorded.
  `runtime.sync.lastObserved` is the last run that recorded a version, with its
  run id and times and whether it is the latest run. Chat's
  `runtime.lastObserved` stays beside it, and the two may differ.

Billing is not inferred from any of this: a runtime name or an absent agent
says nothing about what a sync cost. That policy is #293's.

## 2026-09-30 — Keep the range; compose package and host requirements (#210)

The maintainer's 2026-09-28 ruling retains the SDK range. This supersedes the
unresolved exact-pin question in "What this costs", "The server knows the
version" and "Where the work goes" above. A host can require stricter SDK or
runtime minimums, but cannot weaken a package requirement or escape its upper
bound. The host need not have a semantic version: dependencies still point
host → public packages → dependencies/runtimes.

[runtime-requirements.md](runtime-requirements.md) specifies the declarations,
composition, actual loaded/executed identities, overrides, unknown versions,
diagnostics and evidence for initial requirements. Compatibility and measured
pair status remain separate. The lockfile/rebuild update model, immutable
executables, permission checks, keyless measurement guard and per-turn
provenance remain binding. This specification changes no runtime behavior.

## 2026-09-30 — Boot probes and app initialization are asynchronous (#286)

The maintainer chose asynchronous startup over a shipped supervisor executable
or a synchronous compatibility path. A synchronous subprocess wait prevented
calling the configured group killer at its five-second deadline when a wrapper
dropped uid. The brain CLI probe also waited on a TERM-ignoring command and
could accept the version it printed before timing out.

`createApp` now returns a promise and awaits required backend probes and the
brain CLI check before opening SQLite or starting application services.
`BackendModule.probeRuntime` and both built-in probes return promises too.
External consumers await the factory before wiring a server and handle
startup refusals as promise rejections; descriptors migrate directly to an
asynchronous implementation. Configuration validation order, injected-registry
behavior, subscription checks and version compatibility policy remain intact.

The shared version-command lifecycle has a five-second deadline and a separate
250 ms cleanup budget. Deadline cancellation invokes `killWrapped` with
`SIGKILL` while the child is running, including the configured group helper.
For these calls only, helper execution has a 200 ms limit and falls back to
the ordinary signal route on failure or expiration. Existing turn cancellation
uses its original unbounded helper handling. Readers and timers are cancelled,
and abandoned subprocesses are unreferenced, so inherited pipes or an
unsignalable command cannot keep probe settlement or host exit waiting.
Unconfirmed cleanup is reported explicitly; neither a successful signal nor
a helper exit code proves every descendant stopped.

Real local subprocess tests show cancellation reaches the correct group while
the child is alive, preserve timeout despite a printed version, and exercise
missing, failing, hung and ineffective helpers plus inherited output pipes.
A standalone host exits after giving up on an ineffective killer. Startup
integration tests observe the pending probe before any database exists and
serve a real health request only after successful startup. Tests allow a
1.5-second scheduling margin beyond the five-second deadline; production
cleanup adds at most 250 ms, subject to event-loop scheduling.

### Candidate 2.1.287 comparison (2026-10-03)

The [bounded compatibility measurement](claude-2.1.287-compatibility.md)
reproduces three raw-probe failures on SDK 0.3.287 / CLI 2.1.287, traces the
changed omitted-mode semantics, and records passing production enforcement
controls on both the retained and candidate pair. It leaves measured constants,
declared requirements and permission policy unchanged. A selected explicit-mode
control is diagnostic evidence, not permission to skip the full upgrade probe.

## 2026-10-05 — Mid-turn follow-ups ride the turn's open input (#1003)

The Claude backend used to declare `followUp: false`, on the belief that the
Agent SDK had no mid-turn injection, so the host queued every message sent
during a turn as the next turn. Measured keylessly on SDK 0.3.283 / CLI 2.1.283
(the real bundled CLI against a scripted loopback Messages API), that belief
was wrong:

- With `query()` fed a stream that stays open, a user message written while a
  tool call is still running is not delivered at once and does not interrupt
  the call. The CLI holds it and sends it in the next main-loop request,
  beside that tool's successful result, inside the same turn. It says so to
  the model in a system message ("The user sent a new message while you were
  working"). `priority: "next"` and no priority behave the same. `now` was not
  used, because its name says it interrupts.
- A message written after the model's last step, while the final answer is
  being generated, is not folded in. The CLI ends the turn on its `result` and
  then runs the message as a continuation turn of the same process: a second
  `system/init`, then a second `result`. This happens even when the input is
  closed after the first result, because the CLI drains what it has already
  read before it exits.
- A message stamped with a `uuid` is reported back in `command_lifecycle`
  frames: `queued` when the CLI reads it, `started` when a turn takes it in,
  and `completed` when that turn ends, before the turn's `result`.
- `total_cost_usd` and `modelUsage` on a later result are cumulative over the
  process. `num_turns` and `duration_ms` count that run only.

So the backend now keeps every turn's input open until the turn's last result
(`createTurnInput`, `packages/ui-backend-claude/src/turn-input.ts`) and declares
`followUp: true`. A `result` that arrives while a follow-up is pushed but not
`started` is held. The terminal frame is built from the last result, with the
earlier runs' turns and duration added. If no continuation comes, the held
result is emitted when the stream ends. A follow-up the CLI has not
acknowledged at a result also closes the input. That covers a runtime that
never reports lifecycle frames, which would otherwise wait for input forever.

This changes neither the measured runtime nor the SDK requirement nor the
enforcement policy. The behaviour is re-checked on every CI run, not by the
hand-run probe: `packages/ui-backend-claude/tests/follow-up-delivery.test.ts`
drives the production backend through the real CLI and asserts what the CLI
sent the model, with a control whose CLI never receives the follow-up. A
version bump that moves any of the behaviours above fails that test.

## 2026-10-07 — Sonnet 5.5 runtime and explicit manual approvals (#1213)

**Decision (maintainer, 2026-10-07).** Upgrade to SDK 0.3.292 / bundled CLI
2.1.292 and preserve manual approvals with explicit `permissionMode: "default"`
in the backend and the raw runtime probe. This resolves the mode choice left
open by the [2.1.287 comparison](claude-2.1.287-compatibility.md). Enforcement,
voice and no-grant postures still use their existing hooks and callbacks.

The [official model configuration documentation](https://code.claude.com/docs/en/model-config)
requires CLI 2.1.284 or later for Sonnet 5.5. The npm registry and loaded SDK
manifest identify 0.3.292 and eight exact-version platform dependencies; the
actual native init reports 2.1.292. The dependency remains a caret range,
now `^0.3.292`, with the lockfile selecting this measured pair. No separate
runtime download or updater is introduced. Successful earlier-pair experiments
retain their recorded identities and evidence.

The [sanitized native receipts](https://github.com/schlessera/brain-kit/tree/48227b09076b350d70d9d20b8492ffcfb5b95771/scripts/measurements/claude-runtime-2026-10-07)
record Linux x64, Bun 1.4.2, bogus credentials, fresh homes and config, and a
network namespace containing only loopback. The omitted-mode candidate again
failed the command-shape, settings-rule and rewrite callback cases: a denied
`touch` created its marker without invoking the callback. Explicit default
passes all twelve raw permission cases and five credential controls. The
production probe passes fifteen arms, including three new unenforced manual
approval controls and the original enforcement/settings/rewrite composition.
The measured constant moves only after these actual receipts.

The added production delegation probe runs an actual foreground subagent
through the existing Agent rewrite and inherited enforcement hooks. Both
parent and child request canonical `claude-sonnet-5-5`. The child command
outside the enforced roster reaches the inherited ask, callback and bridge,
and creates no marker; the allowlisted child control creates it without a
grant. The existing native measurement-isolation test denies an outside Read
under bypass permissions and reads the fictional fixture. CI runs these
controls alongside the existing probes. The non-root user mapping for the
isolation test preserves the CLI's refusal of root bypass-permission sessions.

Restored mutations show the guards observe their intended boundaries: removing
the backend's explicit mode executes the denied manual-control write with no
callback; removing enforcement registration fails the child's inherited-ask
assertion; removing the measurement Read denial exposes the controlled outside
sentinel and fails its exclusion assertion. No load error counts as a receipt.

The keyless capability control reports canonical Sonnet 5.5, 1,000,000 context
tokens, 128,000 output tokens and `costBasis: "list"`, with the same canonical
model and `provider: "firstParty"` in native model usage. Its fixed 10 input / 6
output fixture tokens yield a native list-price estimate of $0.00008. This
is CLI metadata against scripted loopback responses, not actual model capacity,
account eligibility, subscription billing or a charged amount. The selected
account is a bogus fixture API key, not a real account; absent account fields
stay absent, and the billing receipt is explicitly unknown. Application price
provenance remains #1206. Live model rates, classifier choices, latency and
first-party-only behavior remain outside this keyless evidence.


## 2026-10-08 — Haiku 5.5 and the 293 runtime (#1238)

The [official model configuration](https://code.claude.com/docs/en/model-config#model-aliases)
requires CLI 2.1.293 for canonical `claude-haiku-5-5`. The package now selects
SDK 0.3.293 / bundled CLI 2.1.293, after remeasurement with bogus credentials
and a network namespace containing only loopback. The npm metadata, loaded
manifest, eight exact-version platform dependencies, SDK-selected binary
checksum and actual native init agree. External CLI overrides remain supported;
a Haiku 5.5 selection adds the evidenced 2.1.293 minimum to the host's own
minimum on both start and resume. Other profiles gain no blanket minimum.

The [sanitized receipts](https://github.com/schlessera/brain-kit/tree/48227b09076b350d70d9d20b8492ffcfb5b95771/scripts/measurements/claude-runtime-2026-10-08)
record all twelve raw permission cases and five credential controls passing,
all fifteen production enforcement arms passing, both foreground delegation
controls passing, and the native outside-Read isolation control passing.
Explicit manual/default mode remains the #1213 ruling. Removing it again
executes the denied manual-control command with no approval callback or bridge
request; restoring it returns all fifteen arms to pass. Enforcement, voice and
no-grant hooks retain their authority. Earlier experiments keep their original
runtime/model pairs and evidence.

The new production Haiku control observes SDK 0.3.293 / native init 2.1.293,
canonical `claude-haiku-5-5` in the SDK options, actual Messages request and
native usage, and explicit default permission mode. SDK and native request
effort are medium. The native alias resolves to Haiku 5.5 and reports all five
effort levels plus adaptive thinking. Native usage reports 1,000,000 context
tokens, 128,000 output tokens, `provider: "firstParty"` and `costBasis: "list"`.
Fixed 10 input / 6 output fixture tokens produce a $0.000004 native list-price
estimate. These are scripted-loopback runtime metadata, not actual model
capacity, account entitlement or a charge. Billing stays unknown. The native
request omits temperature, top_p and top_k. A restored production older-model
substitution makes the actual request use Haiku 4.5 and fails the canonical
request-model assertion, rather than an earlier setup or option assertion.

The existing Models API discovery and profile flow carries the canonical ID
without another model roster. Its effort metadata takes precedence over the
known-model fallback, including an explicit empty set. Unknown context stays
unknown. The fallback's five levels and medium default follow the
[official effort documentation](https://platform.claude.com/docs/en/build-with-claude/effort#recommended-effort-levels-for-claude-haiku-55).
No default chat profile or core completion model changes. No live inference,
new billing policy, authentication fallback or usage-provenance contract is
part of this upgrade.


## 2026-10-08 — Explicit default permissions in the core runner (#1275)

The [separate core permission ruling](https://github.com/schlessera/brain-kit/issues/1275#issuecomment-6066625612)
selects explicit `default` mode, with actual-native compatibility required before
merge. Core now passes `--permission-mode default` in the shared arguments for
`run()` and `runStreaming()` (`CLAUDE_BASE_ARGS`,
`packages/core/src/providers/agents/cli-runners.ts:38-44`). Its existing
`Bash,Edit,Write,Read,Glob,Grep` allowlist and pre-prompt subscription/settings
checks keep their authority. The backend/probe ruling remains separate.

An omitted mode initialized the supported native 2.1.293 fixture in `auto`.
That mode could attempt a Sonnet 5 permission classifier even when the main
model aliases selected Sonnet 5.5. The explicit mode removes that implicit
classifier choice; it does not authorize an auxiliary model or a broader tool
grant. A measurement still refuses an unexpected model or unobserved route and
retains failed attempts and unknown usage. Historical experiment runtimes and
attempts keep their original evidence; evaluations of the changed core source
require a refreshed freeze and independent review.

The keyless native control runs the real core factory and installed CLI with
fictional credentials, an empty home and only a scripted loopback transport in
a network namespace. It observes actual Read, allowlisted Bash and Write, and
an operator-denied Write. Scripted responses establish runtime permission
behavior; they are not provider results, subscription eligibility, model
quality, billing evidence or a benchmark adoption decision.

## Resumed usage accounting measurement (2026-10-16, #2025)

`bun scripts/measure-claude-usage.ts --out report.json` exercised the installed
Agent SDK **0.3.293** and its bundled CLI **2.1.293**, with isolated configuration,
synthetic credentials and a scripted loopback Messages origin. Two serial
`query()` calls shared a session through `resume`; each completed exactly one
response with one input and one output token and no cache tokens.

| Measurement | First turn | Resumed turn |
| --- | ---: | ---: |
| Completed response input/output | 1 / 1 | 1 / 1 |
| Raw result `usage` input/output | 1 / 1 | 1 / 1 |
| Result `modelUsage` input/output | 1 / 1 | 2 / 2 |
| Result `total_cost_usd` | 0.000018 | 0.000036 |

The model was `claude-sonnet-4-6` in both requests. This reproduces CLI
session-cumulative cost/modelUsage without a provider call. It makes no claim
about first-party invoices, cache eligibility or title-request occurrence:
this run captured two streaming main requests and no additional request.

An interactive/voice main result therefore uses completed response receipts,
including child channels once and same-process follow-up continuations. The
host prices those counts through the selected route. Neither the raw terminal
cost nor subtracting consecutive terminal totals is a main-turn receipt:
cancellation can roll cumulative counters backwards. Missing completed counts
remain unknown. Autonomous Queue accounting retains its existing
fresh-runtime semantics, as do fresh nonpersistent handoff helpers.

The host separately reconciles source-qualified cumulative token evidence with
retained completed-response counts for that session/backend. A positive
unobserved remainder becomes an **Unstreamed Claude usage** Activity run, with
unattributed request provenance. Its per-model/token-class high-water mark,
completed counts and turn identity persist transactionally with the auxiliary
run and session-cost addition. A repeated resumed total cannot book that
remainder again, including when it shares the main/subagent model. Main-run
cache/token metrics exclude it; overall Activity/session sums include measured
auxiliary spend once. The reported SDK cost is audit evidence, not a pricing
rate or an amount added to the ledger.

An imported session establishes an unknown opening baseline; historical usage
is not charged as new helper work. Missing totals, unmatched model ids and
counter rollback make coverage partial, never negative main usage. Partial
coverage is retained on the auxiliary run; a missing auxiliary measurement
creates an unpriced run rather than a claim of free work. These conservative
limits also apply after lost response coverage or changed runtime accounting.
Existing frozen Activity rows are not migrated or repaired. #2052 owns the
separate request/channel classifier for title-helper attribution; this
reconciliation does not identify a helper by model name or suppress titles.

## 2026-10-16 — Interactive presets omit changing Git context (#2046)

Both API and subscription interactive turns set the documented flag setting
`includeGitInstructions: false`, after their billing settings are assembled.
This keeps a resumed request's prefix stable across repository commits and
working-tree changes. It also removes the CLI's built-in commit and PR
instructions; a brain may retain its own guidance in its project `CLAUDE.md`.
Restricted turns already use a custom prompt and keep their existing settings.

The keyless real-CLI guard uses SDK 0.3.293 / bundled CLI 2.1.293, a local
Messages endpoint and an offline network namespace. Each billing profile runs
two turns of one session with a new commit and dirty Odysseus note between
them. Tools and system bytes remain identical, and Git branch/commit text is
absent from system and message bytes. Removing the setting exposes the branch
in message context. The environment switch also suppresses Git context, but
the documented setting avoids relying on that undocumented switch.
`excludeDynamicSections` alone leaves Git context in the first user message
and does not meet the absence requirement. These receipts establish assembly
at a local origin, not first-party request bytes, subscription eligibility or
provider cache hits. No live-provider measurement is implied.


### Host-owned stored-login refresh (2026-10-16 amendment)

The maintainer approved host-held Claude OAuth resolution, including ownership
of stored-login refresh, in #1665 (comment 6222696632) and #1666 (comment
6222698058). This supersedes the earlier placement of all refresh inside the
native worker. Login acquisition and account selection remain native; the host
resolver uses the selected stored record without creating a replacement account
or changing billing mode. Pi keeps its supported native authentication runtime.
Command-sourced credentials still execute only inside credentialed maintenance,
never through host shell evaluation.

The bounded server-only implementation reads the trusted host config directory,
not a public request path (`resolveClaudeHostOAuth`,
`packages/ui-backend-claude/src/host-oauth.ts:101-222`). It rereads the record for
every resolution, respects an explicitly supplied setup token, and refreshes
stored OAuth within five minutes of expiry. The measured production protocol is
JSON POST to `https://platform.claude.com/v1/oauth/token`, with `refresh_token`,
`client_id`, and the record's scopes. The record's client ID wins over the
per-request environment override and the native production default. An alternate
OAuth authority is refused rather than sending its refresh token to production.
The returned access token and optional rotated refresh token are saved atomically
in the host-owned record, preserving unrelated data and existing subscription
and rate-limit metadata. These retained fields are not a newly fetched account
profile or evidence that a subscription is valid.

The source qualification resolves the executable relative to the SDK entry,
matching the SDK's own module resolution. SDK `0.3.293` resolves its nested
Linux x64 platform package `0.3.293`, whose executable reports `2.1.293` and
matches the bundled download manifest SHA-256
`8968405e26db478af44eabc4635ab5ca557057b702a54460a59c13e1b253e978`.
A separate hoisted platform package `0.3.292` also exists in the frozen install;
it is not this SDK's selected executable. The refresh shape, expiry margin and
client ID were inspected in the selected executable; the offline test pins its
actual bytes and makes the native CLI read a fictional refreshed store inside
a fresh private network namespace. This qualifies record compatibility and
the bounded refresh HTTP exchange, not paid inference, a real subscription,
or a different runtime's behavior. Earlier runtime measurements keep their
recorded executable identities.

Credential files must be private, owner-held, regular, unaliased and bounded;
links and permissive files refuse. Refresh has a bounded response and timeout,
never follows redirects, and exposes fixed error messages instead of provider
responses, credentials or filesystem paths. Cancellation leaves the prior record
intact and releases owned staging. Host resolution and credentialed maintenance
share a kernel-backed exclusive lock. The lock belongs to the server's open
file description; a short trusted `flock` helper acquires it without a shell,
repository program, credential or inherited host environment. Process exit
releases the descriptor automatically. A contender refuses busy or waits for
its configured admission bound; it never removes an alleged stale owner's file.
The default private per-UID domain is independent of `TMPDIR`, so server and
cron agree. A trusted private test domain isolates concurrent proof; repository
input cannot select it. Hosts must provide the trusted system `flock` helper;
missing or unsafe lock state refuses before credential access.

Credentialed asynchronous maintenance takes writer admission before credential
exclusion and existing output admission. Host OAuth reads take only credential
exclusion and never reacquire an exclusive writer, avoiding inversion with an
active turn. Streaming maintenance retains exclusion until both process exit
and native stdout/stderr EOF, including a descendant retaining inherited
output. A non-streaming output failure kills the command and settles its exit
and other output before releasing exclusion. Cancelling an output reader drains
the native stream. Synchronous
credentialed execution refuses; fixed isolated Git mirror transport uses its
separate credential path. Independently launched native CLI commands do not
participate: the server's command gateway is the serialization boundary.
Atomic publication still compares current bytes before replacing the record
and holds its directory descriptor. The comparison detects observed changes;
it is not an atomic compare-and-swap against an independent native command.

The existing inference relay can resolve host headers anew for each authorized
dispatch after discarding inbound credential headers. Resolver failures expose
a fixed message, cancellation stops resolution, and invalid routes never ask
for a credential. This capability does not select an OAuth destination or
activate ordinary workers. A project-selected endpoint and native account
observation are not permission to disclose a host-held OAuth token.

This internal resolver does not activate the ordinary worker relay. Before that
activation, offline native inference must preserve new/resumed/changed/expired
login, per-request endpoint and model selection, account and observed billing,
concurrent refresh and cancellation, and prove that worker environment, files,
logs and reachable sockets contain no provider credential. The broader network,
policy, socket masking and first-party tool qualification in #1665 also remains
required. No acceptance criterion is waived by delivering this resolver first.


### First-party host-relay native protocol qualification (2026-10-16)

The installed SDK `0.3.293` / selected CLI `2.1.293` can use the existing Unix
relay with a placeholder in its environment while the host resolves stored OAuth
for each dispatch. The offline control composes the existing resolver and relay
directly; it adds no production factory or ordinary-worker activation
(`const relay = startInferenceRelay`,
`packages/ui-backend-claude/tests/fixtures/host-relay-probe.ts:79-80`).
The test verifies the selected binary's checksum and every actual native
process's executable, and runs the entire fixture with an empty ambient
environment in fresh network and PID namespaces. Native inference and refresh
reach real loopback HTTP through the Unix relay. Only the host's lowest fetch
method maps the asserted production inference/token authorities to that
fictional server; no live-provider or TLS interception claim is involved.

Three new/resumed native turns preserve prior message counts of one, three
and five and select Haiku, Sonnet and Haiku respectively. Their upstream
requests receive the initial, changed and refreshed host login, with no API-key
header (`expect(result.requests,`,
`packages/ui-backend-claude/tests/host-relay-native.test.ts:29-33`). A fourth
native query is cancelled while its host refresh is pending: the real upstream
request closes, exact host bytes remain and credential exclusion becomes
available again. Native process environments, worker-owned files and stderr
contain no fictional host access/refresh token; the native environments contain
the placeholder. Mutations which cache the first credential, forward the
placeholder upstream, or discard the native request's cancellation signal each
fail their corresponding native control.

The unaugmented native initialize observations report
`tokenSource: CLAUDE_CODE_OAUTH_TOKEN` and `apiProvider: firstParty`. They do not
report the stored account's email, organization or subscription tier under this
Unix transport. The proof does not invent those fields, validate a real
subscription, establish live billing or show provider cache hits. It qualifies
this protocol composition, not the ordinary launcher, credential-free startup
projection, managed/project endpoint precedence, host-file or socket isolation,
or command-sourced credential compatibility. Those remain prerequisites for
ordinary activation and completion of #1665/#1666.

### Host authority for OAuth inference recipients (2026-10-16)

The maintainer approved explicit host-owned origin authorization in #1665
(comment 6224536886) and #1666 (comment 6224537286). The production first-party
inference origin, `https://api.anthropic.com`, remains implicit. A custom origin
must have explicit authorization in trusted host configuration for this
credential. Native project or managed endpoint settings select a route; they
cannot authorize disclosure of a host-held bearer. An unauthorized selected
origin refuses before reading the credential or attempting refresh. The host
must preserve the selected route rather than silently substitute first-party
inference. Matching uses a canonical scheme, hostname and port, with no suffix
or wildcard match, userinfo, path, query or fragment. Redirects remain refused.
The refresh token still goes only to the qualified production token authority.

The internal resolver requires the actual dispatch origin. The relay supplies
its immutable configured target to the existing credential resolver for each
request. The callback receives a copy: it cannot change that request's route.
Only trusted host configuration may supply the explicit authorized-origin list;
no request, worker state, native account label, model or cost hint supplies it.
This amendment changes recipient authority and leaves native endpoint
precedence as a routing fact. It does not authorize TLS interception, live calls,
or fabrication of native billing or account observations.

**Host configuration shape — 2026-10-22.** The trusted host configuration is
the server environment variable `BRAIN_UI_CLAUDE_OAUTH_ORIGINS`: a
comma-separated list of exact origins that may receive the host's Claude login.
The coordinator chose this shape for #1665 under the requirement above; the
maintainer may override it. A turn's route is the server's own selection: the
profile's `baseUrl` from `BRAIN_UI_CLAUDE_PROFILES`, else the server's
`ANTHROPIC_BASE_URL`, else first-party inference. The relay forwards to that
route, keeping its base path. Before the prompt is sent, the runner refuses a
route whose origin is neither first-party nor listed
(`qualify(settings`, `packages/ui-backend-claude/src/turn-inference-relay.ts:115-140`).
Each dispatch checks the same list again before the credential is read. Native
settings may repeat the server's route, compared as a canonical origin and base
path, but never replace it. A discovered profile never carries a route or a
credential variable name: its cache lives in the brain, so only the fields
discovery writes are read back (`function cachedModel`,
`packages/ui-backend-claude/src/model-discovery.ts:265-273`). An operator whose
existing custom `ANTHROPIC_BASE_URL` receives the subscription login must list
that origin when the host gains managed native storage.

**API-billed profiles — 2026-10-22.** A governed or strict turn on an
API-billed profile uses the same relay. The relay injects the profile's
`ANTHROPIC_API_KEY` as `x-api-key` and its `ANTHROPIC_AUTH_TOKEN` as a bearer
token, whichever the profile sets, and the worker holds the placeholder under
the same variable, so the CLI chooses the same header and reports the same key
source (`export function apiKeyRelayCredential`,
`packages/ui-backend-claude/src/api-key-relay.ts:19-31`). The relay takes the
credential from the profile's own declaration, so an ambient
`ANTHROPIC_AUTH_TOKEN` never rides along to the profile's route. The variable
the profile names, any host `CLAUDE_CODE_OAUTH_TOKEN` and the inference keys
only agent runtimes read (`AGENT_INFERENCE_CREDENTIAL_ENV`) stay out of the
worker, unless the operator admits one explicitly
(`BRAIN_UI_SUBPROCESS_ENV_EXTRA`). Keys the `brain` CLI's own providers read stay on the host too:
the CLI reaches them through the metered provider relay (#1673).
The key needs no origin list: `BRAIN_UI_CLAUDE_PROFILES` declares the key and
its route together, which is the trusted host authorization the 2026-10-16
ruling asks for. The prompt gate applies the same settings-source and route
checks as for the host login, plus the subscription's credential-settings
check: a settings file that sets a credential variable or an `apiKeyHelper`
would stand in for the placeholder. It refuses as a transport failure
(`auth_failure`) rather than a subscription one. Billing stays the API key's:
the CLI reports the same `apiKeySource`. On any relayed turn, the host's
stored login (`.credentials.json` in the selected config directory) is masked
in the worker wherever the host masks do not already hide it. A login file
linked into the brain cannot be masked, so that turn is refused.

The relay can also consume the concrete turn proxy's existing admission,
shared byte counter and redacted recorder. Inference records carry an internal
`inference: true` tag so later taint enforcement can distinguish that transport;
the tag grants no destination permission. Request bodies are bounded while
reading, before provider contact. Response bodies are charged while streaming,
remain open until EOF, and cancel on limit or client/turn cancellation. Parallel
inference and generic proxy traffic share the same turn counter. The inference
counter bounds HTTP application bytes and framing before provider TLS. It does
not measure TLS ciphertext, handshakes or DNS traffic. Generic CONNECT continues
to count opaque tunneled bytes. Records exclude headers, credentials, bodies
and query strings.

Offline native controls compose these internal components and preserve the
three-turn login/model/history observations above, with a fourth-query refresh
cancellation. This is qualified composition, not ordinary default activation.
Credential-free projection of existing native stores, managed/project dispatch
binding in ordinary consumers, all first-party tool paths, reachable-socket
inventory and retained governance events remain required by #1665/#1666.

### Ordinary spawn consumes a host-prepared inference transport

The existing ordinary spawn adapter can explicitly consume the turn proxy's
private directory. It passes that transport to the actual worker launcher and
selects state projection without `.credentials.json` (`const settings =`,
`packages/ui-backend-claude/src/worker-state.ts:186`). It retains exact native
settings, account metadata, shared auto-memory and the resumed transcript;
copy-out still publishes only the existing transcript/memory domains. The host
resolver reads and refreshes the original credential store instead of placing
it in the worker. Default ordinary callers do not select this input yet.

The offline qualification calls the production spawn adapter directly in both
strict and governed profiles, with the installed SDK/CLI and the real proxy,
relay and host resolver (`const spawner = createWorkerSpawn`,
`packages/ui-backend-claude/tests/fixtures/ordinary-host-relay-probe.ts:132-138`).
It checks actual native executable/environment,
three-turn history/model/current-login continuity, a fourth-query refresh
cancellation, shared charged destination records, native-store absence and
reservation cleanup. Removing the adapter's projection selection fails the
named native credential-file assertion (`expect(result.workerCredentialFile`,
`packages/ui-backend-claude/tests/ordinary-host-relay.test.ts:51`). Its strict startup input is the
explicit copied-storage test fixture; this is not native managed/Btrfs storage
qualification.

This explicit composition is an inference prerequisite for the ordinary
cutover. It does not remove other CLI provider credentials, sanitize every
native settings file, establish command-sourced auth admission, activate the
ordinary SDK/turn lifecycle, or complete first-party transport/socket/privacy
qualification. Those limits remain open and do not create a dependency on
closing every other acceptance criterion of #1665 before #1666 can consume
this concrete delivered prerequisite.


### Prepared transport through ordinary SDK assembly

The existing SDK turn builder accepts the same concrete host-prepared proxy
directory as the ordinary spawn adapter (`hostInference?:`,
`packages/ui-backend-claude/src/sdk-options.ts:109`). The explicit selection pins
the inference OAuth placeholder and Unix socket in both the child environment
and native flag settings, using the existing subscription credential-clearing
policy. It does not remove other providers' CLI command environment. Only an
ordinary subscription turn can select this input; API and autonomous turns
retain their existing paths (`const inferenceEnv`,
`packages/ui-backend-claude/src/sdk-options.ts:238-256`). The worker note derives
its active-proxy description from that same selection and retains per-use
outward approvals.

The native qualification now constructs the full SDK turn, including its MCP
server, system prompt, per-turn context and permission hooks, rather than
constructing query options independently (`const sdkTurn = createClaudeSdkTurn`,
`packages/ui-backend-claude/tests/fixtures/sdk-host-relay-probe.ts:210-232`).
Strict and governed controls retain history, model changes, host login
rotation/refresh and refresh cancellation. An actual auto-allowed native Bash
call still reaches the existing per-use refusal: removing the assembled
PreToolUse hook creates the refused file. Native managed Unix-socket overrides
and project API credentials withhold the prompt through the existing
subscription settings check, before provider contact or host credential
resolution (`settingsRefusal(settings`,
`packages/ui-backend-claude/tests/fixtures/sdk-host-relay-probe.ts:247-252`).
The actual process state ledger is observed admitted while the worker is live
and empty after teardown.

The disposable identity qualification also composes these full SDK paths with
the configured identity helper: server UID 21001 launches native inference as
worker UID 21002 in both governed and strict profiles. A fixed fixture wrapper
records kernel identity and credential-presence booleans in held worker state,
then replaces itself with the selected installed native executable. The actual
requests retain model/history, host refresh, account observations and shared
proxy accounting. The worker cannot read the server-private sentinel and has
neither the host credential file nor its tokens. Cancelled recovery keeps its
explicit AbortError copy-out refusal; cleanup still releases the held ledger,
helper records and workers. Strict input here is an explicitly shared copied
fixture, not managed Btrfs admission or ordinary server dispatch enablement.

This input supplies transport, not destination authority or automatic ordinary
selection. Its trusted caller must bind the actual native-selected upstream,
its host authorization and the relay lifetime before releasing a prompt. A
fresh native settings report is not evidence of the client's cached startup
endpoint: the qualified runtime can report changed project settings while
still dispatching to its earlier endpoint. Project/managed endpoint precedence
and live changes therefore require dispatch binding before activation; the
assembly control does not claim that problem solved. Default turn-runner
selection remains unchanged. Complete credentialed-command compatibility,
ordinary credential cutover and remaining socket/privacy qualification stay
separate from this explicit prepared SDK composition.

### Explicit prepared transport in the ordinary turn runner

The ordinary turn runner can consume the admitting host's concrete turn proxy
through the existing sandbox input. It composes the existing first-party
relay and host OAuth resolver with the full native SDK path, including MCP,
permission hooks, system context, initialization and subscription checks.
Selection remains explicit: the server does not automatically populate this
input, and API-billed/autonomous calls retain their current path. Native
startup uses the private Unix transport from process creation, before its
HTTP client can cache a different endpoint. The qualified fixed Linux project/managed settings
that select an unqualified destination refuse before a prompt or credential
resolution. The first-party route is fixed; this slice does not select a
custom recipient or turn project settings into host authorization.

The qualified mutable settings need synchronous kernel event observation as well as bounded
file identities: reading the same bytes again cannot exclude an edit-and-restore
while native initialization cached a route. Lost watches, event overflow,
aliases and unqualified source tiers refuse. Native library loading is lazy;
both the Bun FFI module and native library are loaded only when the prepared
transport selects the guard. An unavailable module/library refuses that
selection without making unrelated turn-runner or declared Node package imports
fail. Concurrent first selections share a load; a failed load can be retried.

A manager-acquired immutable startup view has a different lifetime from a
mutable project path. Only its existing private acquisition attestation can
select retained-view handling. The guard retains that owner and a no-follow
directory descriptor, matching the kernel subvolume UUID, root ID, creation
transaction, read-only flag, parent UUID and filesystem ID to the actual
checkpoint receipt. The lexical checkpoint must still identify the held root
before each dispatch. The existing native output preparation independently
binds the worker's stage to the same checkpoint UUID. Forged/closed views,
replacement subvolumes and closed/reused descriptors refuse. The foreign-object
reuse control preserves the unrelated descriptor when its device/inode differs
from the retained checkpoint; it does not establish descriptor provenance for
another handle reopened to the same inode.
Checkpoint descendants and mutable managed inputs retain their normal alias,
content and kernel-event checks. No inaccessible lexical ancestor receives a
general trust exception.

Cleanup attempts the worker drain, retained input, relay, socket link, timers,
input/listener ownership and existing turn bookkeeping independently, reporting
all failures. A native checkpoint-release failure cannot strand the relay or
leave the session busy. This is not qualification of an orphan host child or
global credential ownership; those boundaries remain separate.

Offline controls use fictional credentials and the installed native SDK. They
retain actual per-dispatch rotation, refresh, session history and model changes
through the explicitly prepared consumer, including the real separate-UID
managed fixture. Fixture SQLite observations are not a new server governance
event contract. Automatic server selection, canonical connection events,
approved custom-origin positives, Pi enforcement, command admission and the
remaining socket/credential cutover stay outside this prepared selection.

## 2026-11-20 — Session request shape and relay qualification (#4306–#4308, #4310)

SDK 0.3.293 bundles CLI 2.1.293 (the installed SDK package and its manifest,
matching `bun.lock`). The offline request-shape probe uses real core MCP
registrations, the production SDK assembly and permission hooks, the Unix
inference relay and a fake upstream. It launches the runtime directly within
an isolated network namespace; it does not qualify the worker boundary.

The relay's local base URL disables native tool search unless explicitly
pinned. The pin must be limited to a selected first-party upstream and must
also enter flag settings, whose env overlay wins over project settings.
Successful discovery on this pair inserts a referenced deferred definition
into the sorted MCP group. The maintainer permits insertion at any position:
every earlier definition retains exact bytes and relative order, nothing is
removed or edited, and only names referenced by the discovery may be added.
Ordinary round trips retain exact equality; system and earlier messages stay
byte-identical. Production non-blocking `.mcp.json` startup, however, omits the
core reads initially and adds all six core definitions after a graph-only
search. Tool search stays off for new interactive sessions on every route,
including direct turns. The prompt gate checks the native effective setting
before releasing input; managed-policy overrides refuse only that turn.
Legacy sessions preserve their inherited tool-search environment and original
unpinned flag input. D44 and [provider history](provider-history.md) record the rule.
The keyless insertion-versus-append byte-prefix comparison measures no real
provider cache hits or savings.

New hosted sessions remove these process-local built-ins and retain the
selection in host prompt-context storage for every later resume:

| Built-in | Hosted reason |
| --- | --- |
| `CronCreate`, `CronDelete`, `CronList` | Native jobs belong to a per-turn process; the host owns durable schedules. |
| `ScheduleWakeup` | Native wakeups end with that process. |
| `RemoteTrigger` | The pinned runtime reports that the tool is disabled. |
| `SendMessage` | The maintainer chose removal: hosted Agent calls are foreground, so no live background agent remains to continue. |
| `ListAgents` | No live background worker remains to address after the foreground Agent call. |

NotebookEdit remains registered for governed typed native writes; a strict-mode
refusal is not evidence that the governed contract is unusable. Reference tools
remain registered and retain their existing scoped refusals. Selection and its
initialization marker share the atomic prompt-context record. A selection digest
validates the version, recorded session list and tool-search pin independently
of later removal lists.
Missing marked selection refuses before state is recreated. A content-free
provenance marker distinguishes a lost known context from a pre-snapshot legacy
session with neither context nor provenance; the latter retains its first
observed post-upgrade append. A genuine legacy
context without either field uses the legacy disallow list;
removing built-ins from a deployment-wide list on resume would rewrite its
roster. Plan/worktree modes, Workflow and ReportFindings remain available:
the direct-runtime probe does not establish that each is unusable inside the
hosted boundary, and working built-ins are not removed on assumption.

New interactive appends opt into the existing independent-call batching brief.
The append is retained once per session, so an older session keeps its wording
in both the SDK input and the provider request. This is request-assembly proof,
not evidence of fewer model steps; that requires a paid A/B.

Fast-mode qualification sets flag-tier `settings.fastMode=true`. On this pair
the local relay still emits `speed: "fast"` for fake API credentials and the
OAuth placeholder, while the native status reports `on`; omitting the setting
reports `sdk_opt_in_required`. The explicit disable reports `disabled_by_env`
and omits wire speed. These are keyless request-assembly observations, not
account entitlement, pricing, throughput or spend evidence.

### 2026-11-27 — Per-session fast output (#4310)

Option A of the 2026-11-20 ruling ships. A session's speed is chosen when it
starts, stored in the host's session catalog, and passed unchanged on every
turn, so a running or resumed session never changes speed. The backend pins
it as the flag-tier `fastMode` setting, which outranks project settings. On
the pinned runtime (SDK 0.3.293, CLI 2.1.293), production assembly sends
`speed: "fast"` on every request through the Unix relay with `fast_mode_state:
"on"` and a byte-stable prefix. The runtime does not gate fast output on a
first-party base URL behind the relay, so no extra pin is needed. The host
still offers it only when the selected upstream is the first-party origin and
no cloud provider is selected; anything else is refused with
`fast_output_unavailable` before anything persists. The prompt gate then
requires the runtime to report `fast_mode_state: "on"` before releasing input.
Per the maintainer ruling of 2026-11-27 on #4310, the EFFECTIVE route is
qualified on direct turns too, and brain-kit names no route selector to do
it: the pinned runtime selects routes from more inputs than a host can list
(profile base URLs, per-request base URLs, gateway credential slots). A direct
fast turn's assembly pins the runtime's own provider policy in the SDK parent
policy tier (`managedSettings: { allowedProviders: ["anthropic"] }`), and sets
`CLAUDE_CODE_STARTUP_FAILURE_RESULTS` so a refused provider ends with a named
result. The runtime then refuses any other route (a custom base URL, a socket,
a cloud or gateway provider) at startup and on contact. The prompt gate admits
the turn only on positive proof that the policy is in force: a settings report
with effective settings, sources, no errors, `allowedProviders` exactly
`["anthropic"]`, and a policy tier (`policySettings`) holding exactly that pin
and nothing else. The runtime enforces only the policy tier, and the report
names a source but not its origin, so a pin from project or user settings, or
a policy tier an admin tier replaced or merged into, is refused by name. A `provider_not_allowed` startup refusal is reported as
`fast_output_unavailable` (`not_first_party`). The pin is never set on a
relayed turn, where the list would refuse the relay's own socket; the relay
qualifies that route, and its settings conflict refuses the turn at any speed
with its existing class. Limits: an admin managed tier on the host drops the
parent tier, so the gate sees no pin and refuses direct fast sessions by name;
the network path and TLS trust (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`) are not
judged, as through the relay. Selectors the host itself can see (every
`CLAUDE_CODE_USE_*` switch and `ANTHROPIC_UNIX_SOCKET`, the names the
subscription guard already clears) are refused early by name.
Any other state (`off` with its reason, `cooldown`, or no report) refuses the
turn by name instead of running it at standard speed. A standard session that
native settings turn fast is a `settings_conflict`. The pinned
binary prices `claude-opus-5-5` fast output at $8 input and $40 output per
million tokens. The host prices fast usage from a copy of that table, as real
spend; see [cost tracking](cost-tracking.md#fast-output-runs-4310). The
runtime may still drop a request to standard speed after a rate limit
(`cooldown`). The host cannot prevent that, so a fast turn whose responses
report `standard` speed, or whose final fast-mode state is not `on`, ends with
a `fast_output_unavailable` error result instead of a plain success, keeping
its output and usage. The UI control is a separate design issue.

The earlier system-role message content array-to-string rewrite is the CLI's
cache-breakpoint carrier: the one message that carries the moving breakpoint is
wrapped as one text block and reverts to a string after. The 2026-11-26
[provider-history amendment](provider-history.md#2026-11-26--string-content-equals-one-text-block-4324)
compares that documented equivalence (#4324); every other earlier byte stays
strict, and the captures assert that the carrier is the only encoding change.

### 2026-11-21 — Off-state retention and mandatory authority

Interactive turns always pass the production prompt gate, including direct API
turns without a runtime minimum. A legacy session has no recorded original
tool-search environment value: its retained pin is explicitly unknown. It keeps
the pre-upgrade behavior of using the current environment without a host flag
pin, after relay credential filtering. No environment value is persisted or
restored from the retention record. A configuration change can therefore alter
that legacy runtime's roster, as it could before upgrade; migration does not
claim to recover or qualify its missing original value.

Selection and route validation precede prompt preparation. Prompt ownership is
persisted only when the gated input is pulled after native-settings checks, so
refused retries leave the original prompt bytes unchanged. The selection digest
covers its version, entire roster and tool-search pin. Settings conflicts, including rejected native settings-control reads after a
successful initialization, use `settings_conflict` without an authentication
event or login action. Initialization failures remain separate. Every context
writer checks encoded UTF-8 bytes against the same 64 MiB read limit before
replacement, including selection migration.

The stored roster records historical membership. If current mandatory
exclusions are absent from that roster, the resume is refused with
`session_roster_incompatible` before persistence or SDK startup. In particular,
a direct session cannot resume under server authority by dropping the three
project MCP writers. A later compatible resume retains every original tool;
no roster is rewritten to manufacture compatibility.

Non-blocking tool-search qualification also observes the newly loaded group of
six intact core definitions changing order on the first resume: the selected
graph moves before the other five, after the SDK bridge definitions.
Qualification asserts that exact ordering and every definition's bytes; the
strict tool guard rejects the reorder. This remains evidence against enablement, not a guard
exception. The maintainer keeps tool search off in #4319. Follow-up #4325
registers static host bridge definitions and forwards execution to a per-turn
sandboxed `brain mcp` process; enablement waits for that path's qualification.

## 2026-11-21 — Static hosted brain read bridge (#4325)

New hosted Claude sessions override the project `brain` MCP entry with an
in-process SDK server. Its six read definitions come from core's static,
versioned definitions, shared with the standalone server without loading a
brain or its configuration. Five common reads carry `anthropic/alwaysLoad`;
`brain_graph` remains deferred. Existing host application, compute and Apify
tools keep their own authority routes.

The forwarder starts one `brain mcp` process at backend invocation, alongside
runtime startup, using the same sandbox, immutable startup view, data tree,
provider masks and limits as the turn. Host code relays MCP requests and
results only. Readiness is awaited only by an early call, for at most 30
seconds; each forwarded request also has a 30-second bound. Failure is a named
tool result, never a host content read. The process and its reservation are
owned until turn cleanup confirms release. It is not retained between turns.

Both the inventory helper and the forwarder share the runtime's ordinary
launch construction, including the operator exec wrapper, worker PATH and
shell-startup variable filtering. The forwarder and runtime share one atomic
runtime-state/turn-temp admission. Each gets half the configured turn-temp
allowance, rounded to whole pages, with any extra page going to the runtime;
the two mount sizes add up to the admitted allowance. The runtime's note and
`turn_temp` tool report its own mount size. New sessions below two pages keep
stdio with `brain_bridge_fallback_temp_allowance`. The reservation remains
charged until both cleanup owners release it, including reconciliation after
a refused storage close. A rejected exit observer still disposes pipes and
attempts storage cleanup in `finally`.

Independent runtime-version preparation stays parallel for ordinary turns.
Restricted autonomous turns first assemble their envelope, then probe with the
SDK turn's exact environment, so version probes receive inference placeholders
and never the profile credential.

The internal session snapshot records bridge version 1 for new hosted
sessions. Previous snapshots, including version 4 selection records, keep the
stdio path and their search pin unchanged. New first-party-origin relayed
sessions pin tool search on in environment and flag settings; other routes
keep it off, and the effective-setting gate remains mandatory. The approved
sorted insertion rule still requires exact earlier definitions and relative
order. Provider cache hits and cost require live provider measurements.

Pi retains its current in-worker reads. Its bridge carries host tool RPCs,
but its native tool contract has no MCP transport or deferred-definition/tool
reference discovery mechanism. Its existing sandboxed reads have no project
MCP startup race; switching their schemas and execution to a second process
would be a separate session-roster change.

Module MCP tools have no static inventory yet (#4381). Every new hosted
session runs `brain module list --json` in a credential-filtered sandbox worker
with the same turn view, before retaining its roster. The helper runs it only
when the project `brain` entry is exactly `bun node_modules/.bin/brain mcp`,
with no environment, working directory or other option, the project's Claude
settings do not turn that server off, and the brain's installed
`@schlessera/brain` is the host's own version (the static definitions are that
version's), and the brain already has an index a read-only open can use (a
SQLite file and, in WAL mode, its `-wal`/`-shm` sidecars, which the read-only
forwarder cannot create while the project's stdio entry can); it runs under the
tool-search setting the bridged session pins. Any other brain keeps stdio.
A turn whose host login lies inside the brain skips the helper. The forwarder
serves read tools only: it keeps the turn's profile, view, data tree and masks
but is launched read-only on every profile (`readOnlyBrain`: the brain itself
read-only, no writable area, workspace or worktree, no output stage), names the brain entry
relative to the worker's brain root so the host plans no runtime path inside
the live brain, and adds its limit hits to the turn's limit report. The host neither reads
brain bytes nor resolves brain paths for this inventory, and keeps no cache.
The maintainer's 2026-11-21 ruling rejects host-side hashing: its input set
cannot safely prove that executable configuration selects the same modules,
and reading those inputs on the host bypasses the worker boundary.

A proven empty module-tool inventory permits the bridge; a dormant module's
declared tools do not count, as the brain's MCP server does not serve them.
The verdict arrives only once the helper's turn-temp allowance is free, so the
forwarder can reserve it. Active module tools, helper failure, timeout, an
allowance not freed within the bound, or malformed output retain the original
project stdio entry and pin search off. Owner logs record
`brain_bridge_fallback_module_tools` or
`brain_bridge_fallback_inventory_unavailable`; these diagnostics never enter
the provider conversation. Resumes use their retained selection and skip the
helper. The extra command is not a `brain mcp` process. Pi keeps its existing
in-worker reads.

The pinned runtime can start a project stdio server even when an SDK server
uses the same name. Bridge sessions therefore reject only the project `brain`
entry with `disabledMcpjsonServers: ["brain"]` in flag settings. The prompt gate
checks that rejection in effective native settings before releasing input;
other project MCP servers retain their existing startup behavior.

The new-session inventory has its own `backend` startup span,
`brain_tool_inventory`, covering the sandboxed command until its verdict,
without cache attributes; the worker's cleanup runs detached afterwards and is
not included. The command overlaps only independent runtime-version and
route-input preparation before `query()`. Its verdict fixes `mcpServers.brain`,
`disabledMcpjsonServers` and `ENABLE_TOOL_SEARCH`, so query dispatch waits for
it. All preparation owners settle before a failure propagates.

Three fresh-process offline component runs measured core-only checks at
252.4, 253.3 and 243.4 ms (median 252.4 ms). Concurrent pinned CLI version and
route-input preparation hid 17.1, 16.5 and 15.4 ms (median 16.5 ms), leaving
235.2, 236.9 and 228.0 ms unhidden (median 235.2 ms). Module-tool checks cost
248.0, 250.0 and 238.7 ms. These measurements include worker cleanup and use
copied immutable fixture storage on a shared host with version probing enabled;
turns without that probe cannot claim its overlap. This per-new-session check
roughly offsets the first-turn stdio discovery saving until #4381 supplies a
static module inventory. Component overlap does
not establish the net change of a native hosted turn. The native observation
attempt could not open `/dev/loop-control` in its proof container.
