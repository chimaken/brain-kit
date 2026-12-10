# Offline native hosted regression

`bun scripts/prove-native-host.ts` runs the real app, Unix native manager and
both Claude and Pi workers sequentially against a separately owned 4 GiB Btrfs
loop filesystem, as both UID 1000 and UID 0. Each run must complete cleanup
before the next begins. Use `--backend=claude` or `--backend=pi`, and optionally
`--app-uid=0` or `--app-uid=1000`, for a focused run.
Run `bash scripts/ci-runtime-setup.sh --native` to prepare the image and kernel
prerequisites. Preparation can download dependencies; the proof uses
`--network=none`, `--pull=never`, the normal test network guards and loopback
HTTP/WebSocket clients. Missing prerequisites fail the selected runtime job.

The Claude UID 1000 cell of a default run then runs the media review flow's
worker scenario (#2783) in the same container:
`packages/ui-server/tests/media-review-flow.test.ts -t "in maintenance workers"`.
Its server, CLI and Git run as the app UID (`BRAIN_MEDIA_FLOW_UID`), as the
hosted app does. It runs every brain command the review server issues in a maintenance worker,
with that suite's test-only copied checkpoints rather than this Btrfs volume.
It applies Keep a permanent copy and undoes it, and holds the server, the CLI
and `brain sync` to one count. The fixture records the command and its exit
code in `native-fixture.json`.

`--apply-timing` adds one strict conversation after the cancellation checks
(#2835), once the earlier turns' index refresh has finished. Claude calls its
turn's `brain-ui` MCP `write_file` handler 20 times and `edit_file` 20 times,
then admits `mcp__brain__brain_search` through its `PreToolUse` hooks and runs
the search in the turn's actual strict worker, through the brain's own MCP
server started with `BRAIN_ROOT` pinned to the brain path (#2848). pi's fixture
model makes the same 40 calls through host apply, then calls `brain_search`,
`read_file` and `bash` (`cat`), all in its worker. Every host apply and index
barrier is timed at the bridge, and the copy and seed of the turn's data tree
at admission, with the host load before and after, in `apply-timing.json`. The
run fails unless both medians are at most 300 ms, the in-worker search sees all
20 edited notes, Claude's MCP server reads the data tree and pi's reader and
shell see the edits. Each mounted tree's Btrfs allocation (`btrfs filesystem
du`: total, exclusive and shared bytes) is recorded once seeded and again when
the turn closes it (#2911). The run fails unless every seeded tree's exclusive
bytes are below a tenth of its total, the proof that it shares the
checkpoint's extents. It is a measurement, not part of the default
qualification.

`--observation-timing` measures the turn journal's per-call cost (#2834) and
provider/MCP startup (#4420). For pi, 11 fresh governed conversations each make
20 calls of one tool, one call per request: `read_file`, `brain_read_base`,
`query_activity`, `inbox_list`, `brain_search`, `write_file`, `edit_file`, a
reading `bash`, a writing `bash`, and `read_file` once after one `write_file`
and once after one `bash` in the same worker. For Claude, 3 fresh governed
conversations each make 20 calls: `read_file` (`Read`), `brain_read`
(`mcp__brain__brain_read`, inline in both `bridge` and `stdio` modes), and
`bash write` (`Bash`), directly comparing bridged vs
legacy stdio MCP tool latency and measuring the post-tool hold to the next
provider request. For each call it records the model-side round trip (response sent
to next request received), the tool time between the host's `tool_use_start`
and `tool_result` frames, and every journal observation and worker hold in
between. Both backends then run 10 one-write turns and record journal begin and
finish. It then times admission (#3355), reading each turn's lifecycle record
with its `subPhases`: (a) the process's first governed turn, (b) the first turn
after 300 notes changed while no turn ran, and (c) the first turn after 30 turns
recorded on a journal clock 31 days behind. Scenarios (b) and (c) wait 65 s
first, past the hosted app's idle observation interval. The five last harbour
turns are the warm baseline. Medians, p95s, per-call rows, the admission
phases and steps per scenario, `admissionMode` (`workspaceMode` and
`stateBoundaryMode`), `claudeProvider` (MCP mode, MCP init readiness, tool-search
status, provider-history summary and post-tool hold), and the host load before
and after are in `observation-timing.json`. It is a measurement, not part of the
default qualification.

`--tree=large` adds deterministic empty workspace/dependency files and tiny
content-addressed journal objects before the app starts. Defaults:
`--workspace-entries=80000 --dependency-entries=19000 --journal-objects=30000
--checkouts=40`. Workspace leaves are spread across the named checkouts and
nested `node_modules`, with `.git` directories and `.gitignore` files. Counts
are generated entries, separate from the pre-existing CLI/notes fixture.
The `tree` artifact section records these counts, five warm turns' per-step
medians, observer bootstrap time, `workspaceMode` and each warm sample's
`{ turnId, workspaceMode, workspacesWritable }`. For `--tree=large`, the warm
harbour session opts in to code changes through
`PUT /api/drafts/:id/code-changes` and `profileDraftId` (`workspaceMode:
"code-changes"`), so `resolveWorkspacesMount` runs the `workspaces/`
outside-link scan and mounts `workspaces/` writable (`workspacesWritable:
true`); default (small) runs stay in `"inspect"` mode and omit the `tree`
section. Compare a default run, a full large run,
and a large run with `--workspace-entries=40000` on the same runner. The tenfold
and proportional sensitivity criteria are qualification measurements, never
shared-runner CI time budgets. The `tree.coldCache` row is unavailable by
default, with its reason: a default run never mutates the runner's page cache.
`--cold-cache` (with `--tree=large`) asks for one more admission in the warm
conversation right after `sync` and `echo 3 > /proc/sys/vm/drop_caches`, which
empties the page, dentry and inode caches of the whole host. It runs only when
the runner also declares itself isolated with
`BRAIN_NATIVE_PROOF_ISOLATED_RUNNER=1` in the environment of
`prove-native-host.ts`: a throwaway VM or a dedicated host that nothing else
uses. The proof's AppArmor profile denies writes under `/proc/sys/vm` and is
not widened for this: the proof writes `cold-cache-request.json` into its run
directory, and `prove-native-host.ts` drops the cache on the host (directly as
root, otherwise through `sudo -n`) and answers in `cold-cache-response.json`.
It answers one request per run. Without the declaration, or when the drop
fails, the row stays `{ available: false, reason }` and no cold admission
runs. A present row is `{ available: true, dropMs, sample }`: `dropMs` spans
the request to the host's confirmation, and `sample` has the same shape as a
warm sample. Default runs omit the `tree` section. Admission scenarios and warm samples
retain the integration base's backend milestones, backend steps and missing
evidence; closing steps remain in their sibling artifact. Parameter values
are whole decimal integers and each size option may appear only once.
Large-tree health, WebSocket, admission, Stop and settlement waits use a measurement
watchdog sized as 120,000 ms plus 2 ms per configured leaf/object and four
entries per checkout; the per-test timeout scales with that watchdog. The Python fixture derives
its outer process timeout from the same size model and test load factor,
leaving at least two minutes beyond the effective inner timeout. This is
a hang bound, not a performance promise. The small qualification keeps its
existing one-second health/WebSocket, ten-second admission and Stop assertions.

`--cpus=N` passes Docker's `--cpus=N` to the proof container, so the app, its
workers and the fixture share N CPUs (a decimal from 0.01 to 1024). It is how
#4286 reproduces a hosted Pi turn's seconds-long wait before its first model
request on a runner with more CPUs: compare `--backend=pi --observation-timing
--tree=large` at `--cpus=0.5`, 1 and without the option, on the same runner.
`native-environment.json` records the quota. Without the option, the Docker
arguments are unchanged.

Admission component experiments must distinguish real namespace-probe and
FULL write-worker timings from copied startup-view fixture costs. A copied
large tree measures copying, not a native Btrfs checkpoint; bypassing a guard
measures only an unsafe upper bound. Record the tree sizes, source revision,
paired samples, order, mount-query count and load with the recommendation.
Component medians do not add up to an end-to-end admission saving. Use the full
`--observation-timing --tree=large` run to qualify any proposed change, including
its refused-admission cleanup; keep throwaway bypasses out of the landing diff.

`observation-holds.json` prints each lifecycle's hosted hold records, closing
steps and recorder/idle milestones alongside the existing timing artifact.

The path matrix records 12 physical worker-freeze samples for each actual 0,
1, 20 and 200 changed-path window, then 12 one-path windows after 10,000 rows.
Counts come from committed sequence deltas, not requested writes. A periodic
observation joining a slow window keeps its `sharedHold` label and remains a
valid physical-stop sample; all such windows contribute to cell medians/p95s.
Individual tool-phase attribution remains separate when a physical hold spans
several observations. Partial/count-mismatched windows are retained in
`rejectedSamples` and retried. The request's explicit watchdog owns the matrix;
server and client idle deadlines are disabled for that request only.

`--claude-mcp=bridge|stdio` selects the Claude MCP comparison mode (#4420,
#4325). Default `bridge` seeds the canonical `.mcp.json`, `@schlessera/brain`
package manifest, and readable `.brain-index/brain.db` so `brain-bridge-inventory-entry.ts`
returns `core-only`, activating the per-turn brain bridge with first-party tool
search (`ENABLE_TOOL_SEARCH="true"`), deferred freeze (#4292) and prompt-gate
effective-settings verification (#4319). `--claude-mcp=stdio` adds an explicit
`env` property to `.mcp.json` so inventory exits `NOT_CANONICAL`, exercising
the legacy project `.mcp.json` stdio server with `ENABLE_TOOL_SEARCH="false"`
and `MCP_CONNECTION_NONBLOCKING="0"` (so the stdio server connects before the
first model request, attributing stdio startup cost to `runtime_to_sdk_init` /
`first_relay_request`) without modifying product code. Without the option,
Docker arguments are unchanged; when set without `--backend=claude`, it applies
only to Claude cells. `observation-timing.json` (`claudeProvider.mcpMode`, `mcpInit`,
`toolSearchEnabled`, `postToolHold`) and `claude-provider-history.json` retain
the mode that ran so paired comparisons attribute startup and tool latency to
the actual MCP path. For paired host-overhead qualification (#4420, #4278),
alternate candidate and `main` on one isolated VM for at least three repeats
with a disk I/O benchmark across both backends, both UIDs, default, `--tree=large`,
`--tree=large --workspace-entries=40000`, and both `--claude-mcp=bridge` and
`--claude-mcp=stdio`.

The `backendStartup` section (#4285/#4286/#4420) includes the first turn after
server start and those five warm turns. Each sample carries invocation to
first relay receipt when observed, the observed turn `endedAt`, `backendMcpInit`
readiness when reported, the `openSubPhases` backend steps, their host receipt
timestamps and worker clock tags, and `backendMissingEvidence` for unavailable
SDK marks. Worker durations are reported from `workerElapsedMs`, separately from
host intervals. Nested resource/session/initialize samples overlap; do not sum
them.

Both Claude and Pi run their real SDKs (`coverage: { worker: "native", sdk:
"native", firstRelayRequest: "required" }`) against keyless loopback Anthropic
SSE servers (`claude-inference.ts` and `pi-inference.ts`). Claude must provide
`host_probe`, `worker_host_probe`, `worker_launch`, `runtime_to_sdk_init` and
`first_relay_request` on the first sample and every warm sample, plus
`backendMcpInit` reporting `brain` connected (in-process `brain-ui` is recorded
via `mcp_connect:brain-ui` in `backendMissingEvidence`, and `brain_tool_inventory`
is recorded when the backend runs bridged inventory). Post-relay Claude CLI worker metrics
(`cli_time_to_request`, `cli_ttft`, `cli_ttft_stream`) are reported with
`timeBase: "worker"` at their terminal result receipt point within `endedAt`.
The historical `claude_worker_fixture` projection mode remains unit-tested in
`lifecycle-timing.ts` for older mock-query records.
The Pi fixture runs its real SDK and must provide all seven startup steps
(`preparation`, `host_probe`, `worker_spawn`, `bootstrap_imports`, `resources`,
`session`, `initialize`) plus a relay receipt. Every required step must be
complete on the first sample and each warm sample. A receipt alone cannot
qualify a startup breakdown.
Admission qualification separately requires finite, ordered, explicit start and
completion milestones plus explicitly completed steps with the exact phase
`governed` and `journal` in `subPhases`. Terminal-fallback durations, open
phases with those prefixes, and unfinished steps cannot supply that proof. Every admission step must lie
inside its exact phase start/completion milestones. Backend or
future open-phase entries cannot satisfy that assertion; observed zero-duration
admission steps remain valid.
Pi must also carry its `first_relay_request` step matching the observed relay
milestone. Both fixtures require `first_backend_frame` when the observed frame
is strictly before relay receipt (or no receipt was exercised), with the
step's timestamps matching that milestone. Equal millisecond timestamps do not
establish callback order: a frame step may be absent when receipt ran first,
and a present frame step must still match the milestone. A frame observed
after relay receipt remains outside the bracket.
Every backend entry's host start/end observations must be contained between
invocation and relay receipt. Worker durations keep their independent clock;
both host timestamps must be the same receipt point inside the bracket.
Claude's worker-only fixture uses the observed turn end as its qualification
upper bound, without claiming a model request. Its Activity `firstFrameAt`
can be set by `prompt_prefix` during SDK option assembly before worker launch.
A missing terminal bound cannot be replaced by that early frame. Required
host stages must use the host clock.

Its `phases` section (#2915) attributes each observed writer's worker hold and
each harbour turn's journal begin and finish to their steps: the queue for the
journal, the wait for room behind earlier releases, checkpoint, delta,
metadata reads, capture, each turn's record, publication and facts query, the
commit and, for finish, its end record, object collection and publication. The
app child stamps the journal's internal observation trace, and the fixture's
manager stamps each request's lock wait (with the operation it waited behind)
and its steps, both with `performance.timeOrigin + performance.now()`. A
checkpoint or delta step is broken down by the one manager request that arrived
inside it; the run fails unless every such step pairs with exactly one request
and each checkpoint answered before its step ended, which is the proof that
the two processes' clocks agree. Per-phase medians count an absent phase as
zero; coverage is attributed time over the independently measured hold or
journal call. `observation-traces.json` keeps the raw traces and manager spans
(`scripts/native-proof/observation-phases.ts`).

`bun scripts/prove-worker-identity.ts` is a separate required runtime cell for
the host identity protocol. It compiles the test-only helper on the host without
setuid permissions, then installs it as root-owned setuid only inside its owned,
network-disabled disposable container. The server runs as UID 21001 and the
worker as UID 21002. This cell uses the pinned native seccomp profile and narrow
listed capabilities without `SYS_PTRACE`. `SYS_CHROOT` accompanies `SYS_ADMIN`
for the short helper's entry into the authenticated manager stage mount
namespace; dropping it makes the actual managed-stage launch refuse. The same
cell reuses the owned 4 GiB Btrfs fixture for sealed stage authority and private
checkpoint capture, and runs the fixed reader's descriptor/bounds/cancellation
controls. Its strict provider-index turn places its data tree on the managed
volume (#2911): the separate-UID worker reads its own tree, gets `EROFS`
writing it, and can neither read a peer turn's tree nor list the manager's
`trees/` area, and the manager has removed the tree once the turn ends. Its outer container permits the
fixture helper's UID transition; the actual worker must still prove
`NoNewPrivs=1` and zero effective capabilities. The other native cells retain
their existing outer `no-new-privileges` setting. No helper is installed on the
host. Missing prerequisites and failed controls fail the runtime job; source,
binary and filter hashes, image identity, logs and owned-container cleanup
receipts are retained under `tmp/worker-identity-proof/`. The fixture is protocol
qualification, not a production helper distribution; production packaging and
installation belong to the hosting template.

Both Claude and Pi use their actual backend adapters, production worker
launchers, real SDK runtimes, and keyless loopback Anthropic SSE transports
(`claude-inference.ts` and `pi-inference.ts`). On Claude, the host child wraps
`globalThis.fetch` after the offline test preload to rewrite only
`https://api.anthropic.com/v1/messages` and `/v1/messages/count_tokens` to its
loopback server, keeping the offline network guard in force for every other
host while exercising first-party upstream qualification (`#4306`, `#4292`,
`#4319`, `#4325`). Every captured Claude `/v1/messages` exchange is checked
against the provider-history guard (`verifyClaudeProviderHistory`,
`scripts/native-proof/claude-provider-history.ts`) across turns: previously sent
tool definitions preserve exact bytes and relative order, newly added tools are
limited to valid referenced deferred discoveries, system and earlier messages
preserve the append-only prefix, and no internal host notes enter provider
requests (`claude-provider-history.json`). Both backends retain the real app
admission, worker, native storage and journal. The proof checks real first/warm
writes, Stop, admission cancellation, reconnect and owned cleanup.
A fixed Python witness executes inside actual agent and automatic index
maintenance workers: capabilities are zero, `no_new_privs` holds, all seven
Btrfs mutation ioctls and trusted OverlayFS markers are denied, and native
manager state/socket paths are masked. UID-0 workers also prove `/proc` is
read-only; the root app must emit its existing boot and status warning.

On this managed storage every governed turn runs on its turn egress proxy and
the host inference relay. In the first and warm turns, each worker fetches a
fixture origin as `localhost`, which only the proxy resolves. The proof reads
`ui.db` and requires exactly one durable `egress_connection` record per turn
for that fetch. The record must carry its host, port, path, method, bytes and
outcome, the turn's session, the interactive actor and the governed profile.
Both backends' model requests appear as their own records with `inference: true`
(`127.0.0.1` for Pi, `api.anthropic.com` for Claude), and both fixture servers
accept only the host-held fixture key, so any request bypassing relay
credential injection fails (`egress-records.json`).

The fixture refuses an existing loop1790, creates an exclusive fully allocated
backing, and verifies its device/inode/minor before format and cleanup. Its
bounded filesystem preserves the existing 2 GiB free-space floor. The Docker
supervisor has only the listed capabilities needed to own the fixture and
native manager. UID-1000 apps have no capabilities. UID-0 runs additionally
grant the fixture supervisor `SETFCAP`, required by Linux 5.12 and later to
map parent UID 0 into a new user namespace; untrusted workers still have zero
capabilities. This is fixture setup, not a production permission change.
The operator-owned artifact directory permits both fixed app UIDs to traverse it
without DAC override. Source and Bun mounts are read-only. Receipts include
app phases, worker authority, native operations and
exact owned-resource cleanup under `tmp/native-host-proof/`.

The hosted runtime job also records a root-only btrfs kernel trace around the
proof (`dead-root-trace.sh start <file>` / `stop`). Btrfs queues a deleted
checkpoint for its cleaner only when the last in-memory reference goes away.
If that happens after `subvolume delete --commit-after` has woken the cleaner,
reclamation waits for the next commit-interval pass, about 30 s later. A
reference that outlives the delete by even 1 ms therefore exhausts the
manager's release deadline. `dead-root-trace.ts` matches each delete to its
root and writes `dead-root-summary.json`, which records whether the delete
itself queued the root or another task did, before or after the commit, with
that task's kernel stack. The deliberate descriptor, cwd, transient
descriptor and namespace controls appear as `after-commit`. The manager wakes
the transaction thread while a deleted root awaits reclamation, so the
transient control is dropped within about a second. The held controls still
reach the release deadline. The trace is diagnostic evidence, not a
proof gate. Locally it needs root, tracefs, kprobes and kernel BTF.

`seccomp.json` derives from Moby's Apache-2.0 profile at the revision recorded in
`seccomp-source.json`; `LICENSE.seccomp` preserves its license. The derivation
adds the namespace calls needed by the real worker harness and removes the
existing explicit `clone3` errno rule so that the added allowance applies.
The default-deny action and every other upstream rule remain unchanged.
`systempaths=unconfined` permits a new procfs in the worker's namespace; it does
not disable seccomp. These fixture controls follow the namespace requirements
documented in `docs/hosting/agent-workers.md`.

When Docker reports AppArmor support, runtime setup must load the separately
named `brain-kit-native-proof` profile; loading or using it unsuccessfully fails
the proof. `apparmor-source.json` pins its Moby template. Its policy changes permit mounts and `pivot_root`, and exempt exactly
`/proc/sys/user/max_user_namespaces` from the non-kernel sysctl write deny.
Bubblewrap writes the first private user namespace's quota before entering its
second namespace to enforce maintenance's existing `--disable-userns` and
`--assert-userns-disabled` flags. Every other previously denied sysctl path,
including shorter prefixes, siblings and suffixes, remains denied. The
capabilities-zero maintenance payload must fail both a quota write-open and a
further user namespace creation. Runner and outer-container quota values must
remain unchanged; the proof never writes either parent quota. These restrictions
apply to maintenance; agent-turn capabilities remain unchanged.

Native qualification requires healthy boot maintenance, first/warm session and
journal profiles actually reported as `governed`, indexed worker notes after
clean shutdown, and all authority and cleanup assertions. Strict fallback is
not a passing governed qualification. It does
not replace the daemon default. The same Moby license applies. A host without
AppArmor records that absence explicitly and provides no enforced AppArmor
qualification.

## Event observation

The child app appends JSONL events; the newline commits a record for proof
observers. A concurrent filesystem read can return an exact prefix ending
inside the writer's valid JSON. Live observers validate every complete record
and withhold the unterminated tail, including a valid JSON object whose newline
has not arrived. They never trim or parse that tail as a committed event.
After child exit, any remaining tail fails the proof. Malformed complete JSON,
invalid UTF-8 and records without an object/string kind fail immediately.
All live event counts and matching predicates share this rule. Final provider-entry
and whole-brain-scan counts are checked again after shutdown, so a pending live
tail cannot hide a forbidden event that commits later.

The first pending observation is retained as `event-observation-pending.bin`
and `.json`; the first malformed complete or incomplete final evidence is retained as
`event-observation-failure.bin` and `.json`. These are exact read snapshots,
separate from the later shutdown `events.jsonl`. Metadata records phase,
live/final state, reader PID, byte boundaries, snapshot SHA-256 and file identity,
size and modification time before/after the read. Pending captures are bounded
to the first observation per fixture; an error capture remains mandatory and
shutdown cannot overwrite the first failing read.
These artifacts diagnose observations; they do not establish successful native
admission, cancellation, refresh or cleanup on their own.

`bun run test scripts/tests/native-event-log.test.ts` covers framing, a real child
append barrier, exact retained evidence, malformed complete records and strict
shutdown. The full native runtime still supplies the backend/UID qualification.

## Native release observations

When a checkpoint's real `btrfs subvolume sync` exits unsuccessfully, the
fixture retains `run/native-release/<checkpoint-id>.json` beside its native
operation log. The observer records the pre-delete root identity, command
exit, termination signal and synchronous abort context when available. Bun
can omit caller frames across native abort callbacks; an absent frame does
not identify or exclude a cancellation source.

Samples at 1, 5 and 15 seconds, plus failure completion, inspect only the
isolated fixture container's `/proc`. They report matching checkpoint paths
or device identities in open descriptors and cwd/root references, matching
mount rows, a bounded cwd/root/process census, mount-namespace descriptors,
sync process state and observation errors. Limits are 256 processes, 256 descriptors per
process, 64 references, 64 mount-namespace descriptors and 16 mount groups per sample;
truncation is explicit, including truncated error samples.
Path matching can miss references renamed or aliased in another namespace,
and device metadata can be unavailable after deletion. Missing references
therefore do not prove that no reader remains. Successful sync commands leave
no diagnostic file. The observer preserves command arguments, signals and
existing transport deadlines and restores its wrapped globals after the test.

The Pi UID-0 cell holds both a real checkpoint file descriptor and, in a
separate case, a child process cwd through the
unchanged 30-second client deadline. It verifies the unknown release outcome,
recorded connection abort and killed sync, and observation of that exact
reader. Closing the reader must allow the same checkpoint identity to reconcile
to deleted. This control demonstrates a retained-reader failure class; it does
not establish the cause of the historical automatic-index failure in #1967.
All four original backend/UID admission and automatic-index checks still run.

The same cell checks the manager's identity checks through its one long-lived
identity inspector (#2872). A recorded checkpoint made writable is refused by
checkpoint, by both sides of delta and by release, which deletes nothing; a
read-only live brain, a nested subvolume and enabled qgroups are each refused
by checkpoint. The manager starts exactly one interpreter for all of it, and
that interpreter's answers for the live root and the loop device equal a fresh
`python3 -I -S` launch of the same program.

The Pi UID-0 automatic index also starts a marked detached descendant inside
its actual maintenance worker. The child uses the immutable configuration
view as cwd and remains in that worker's PID namespace. A bounded 50 ms host
witness records up to 16 identities (PID plus kernel start time), their cwd,
mount namespace, ancestry and observed death. The normal case requires two
actual descendants to have exited before queued refresh completion. This is
sampled evidence for these marked children, not an exhaustive process trace.

A separate, explicit fault-injection command reproduces the automatic-index
release failure while preserving the original completion guard:

```sh
bun scripts/prove-native-host.ts --backend=pi --app-uid=0 --retain-index-namespace
```

**Expected exit: 1.** This is an intentionally failing reproduction, not a
healthy native qualification. The fixed offline fixture opens a handle to the
first witnessed index worker's mount namespace, retaining its mounts after
its processes exit. The unchanged client deadline interrupts checkpoint sync,
records unknown outcome and `automatic_index_failed`, and the original
`NATIVE_AUTOMATIC_INDEX_COMPLETED` assertion fails. The fixture closes that
exact namespace handle when the real sync exits unsuccessfully; same-identity
recovery and owned outer cleanup remain in force. A failure for a different
reason does not reproduce this case. The descriptor and cwd controls still run.
The flag requires explicit Pi UID 0 and never applies to the default matrix.

Inspect `run/index-descendant-lifetime.json` for the witnessed namespace and
its retained descriptor/close time, then correlate it with the failing root's
`run/native-release/<checkpoint-id>.json`, native operations and ordinal-1
failure event. The descriptor's `mnt:[...]` identity must match the witnessed
worker namespace after the marked child exits. Root-path descriptor/cwd and
mount lists can all be empty while that namespace handle retains the mounts.
The observer reports such namespace handles separately; they are not asserted
to reference a particular checkpoint without that correlation. Linux documents
this lifetime in [namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html).

This constructed full-index failure distinguishes process exit from namespace
lifetime. It does not establish that the historical #1967 run retained a
namespace handle, and selects no production correction or deadline change.

The full command without selectors first qualifies all four healthy cells,
then runs this separate negative control. It returns success only when the
negative control fails on the exact original assertion and its complete
artifacts prove the retained namespace outlived the child, the matching handle
closed, the same root subsequently synchronized, ordinal 1 stayed failed,
ordinal 2 completed, and owned cleanup and both quota checks passed. A missing
prerequisite, unrelated failure, absent observation or unexpected passing index
fails that verification. `index-release-reproduction.json` records this as an
expected failure with `qualification: false`; it does not turn the failing
invocation into a healthy fifth matrix cell. The selected hosted runtime job
therefore exercises the reproduction under its enforced AppArmor profile too.

So every log of the `runtime_host` job that runs native managed hosted
admission (`runtime_host (1)`, one native proof per job since #5808), green or
red, holds a Pi UID 0 invocation that fails
`NATIVE_AUTOMATIC_INDEX_COMPLETED: NativeBrainManagerError: Native manager
outcome is unknown … AbortError` and then `Native hosted proof failed (1)`.
That is the control failing as designed. The parent prints each of its lines
behind `expected-failure control | ` (`scripts/expected-failure-log.ts`), and
`bun scripts/github/pr-status.ts <pr> --failures --logs <dir>` counts them instead of
listing them. The plain lines after them are the verdict.
`Verified expected automatic-index failure …` means the control passed. A
thrown `NATIVE_INDEX_RELEASE_REPRO_<fact>` means it did not fail as designed:
it failed somewhere else, or its evidence is incomplete. Every other failure in
the job belongs to the phase that `BRAIN_RESOURCE_RECEIPT` records with
`"success":false`. #2921 traced six recorded "automatic-index aborts" to this
control. Each of those jobs had failed for a different, separately owned
reason.

## Reference pool allocation

`bun scripts/prove-reference-pool.ts` is the reference pool's required runtime
cell ([#2428](https://github.com/schlessera/brain-kit/issues/2428)). Inside the
pinned image, `reference-pool-fixture.py` refuses an existing loop2428 or
loop2429. It owns a fully allocated 1 GiB brain store and a separate sparse
2 GiB pool volume, mounted `discard=async`. It enables simple quotas through
`BTRFS_IOC_QUOTA_CTL`, because the image's btrfs-progs 6.6 predates
`quota enable --simple`. It then runs `reference-pool.native.ts` against the
real manager with 256 MiB combined and 32 MiB per-operation limits.

The cases cover empty, metadata-heavy, noncompressible, compressed, sparse,
inline, preallocated, hardlinked, reflinked, partially cloned, snapshotted,
COW-edited and Git roots. They also cover write-time `EDQUOT`, concurrent
admissions, a second ledger consumer, deletion of a source a snapshot still
references, an open hold through the deletion deadline, crashes around each
durable transition, stale identities, foreign qgroups, nested subvolumes,
pool ENOSPC, restart reconstruction and the `brain-native-store pool`
projection. A publication case ([#2429](https://github.com/schlessera/brain-kit/issues/2429))
runs a long-lived bubblewrap reader bound to one view only. It reads by path,
open file and working directory across a name swap, staging, unpublishing and
an interrupted publish. An acquisition case runs the real reference service and
its transport workers against the pool: it fetches and checks out a
1,200-file Odysseus repository into a quota-limited root and reads it through
its view. The container therefore also has `SETUID`, `SETGID` and `SETFCAP`
and unconfined system paths, like the native host proof, so the transport
workers can map their user namespace and mount their own `/proc`.

The managed GitHub case (#3613) uses real TLS and Git through the bounded host
wire, actual production maintenance workers and native sealed publication.
The image installs OpenSSL and the system CA bundle during dependency setup,
before offline execution; certificate generation never installs a package.
Only fixed DNS/TCP and a fixture CA replace the remote service; the disposable
network-none container's system CA bundle is restored in cleanup. It verifies
commit/tree and actual native root/generation mapping, a credential-free
offline worker read, the kernel's `EROFS` refusal, turn byte charges and grant
revocation after native sealing. It enables no repository read-trust exemption
and does not claim both-backend equivalence for the managed path.
A managed-worktree case ([#2430](https://github.com/schlessera/brain-kit/issues/2430))
edits a writable snapshot of sealed source, diffs two of its read-only
checkpoints and grants it to a running non-root bubblewrap worker through an
access generation, then parks it, adopts an interrupted grant on restart and
closes the generation.
A growth case ([#3515](https://github.com/schlessera/brain-kit/issues/3515))
acquires a generated Odysseus repository cold into two views. It adds a
worktree and a changed refresh, both within the ruled thresholds, and expects
`poolGrowth` to report no flag. Then it grows the worktree past 25 % of its
cold acquisition, refreshes with new data past 0.75x, and publishes a third
copy. It expects exactly those three flags, unchanged recovery records and the
same result from `brain-native-store pool growth`. Names planted in a view
that escape it or resolve to an unpublished root or a worktree make the status
unavailable.

Case 18's S7 allocations use `createFixtureWorktrees`: at most three allocation
attempts (the initial allocation plus two fresh identities). Only an
`unavailable` worktree creation error with the exact changing-pool message may
defer, and the original create/checkpoint error must independently have that
exact native error class, code and message. Receipts name the refusing phase.
Before proceeding, each refused root and baseline must have a release
receipt in `deleted` or `reclaimed`, no path or grant, and no retained worktree
row; the recovery census must agree. A reclaimed checkpoint may have been
forgotten, so its release receipt remains required. Deletion does not claim
reclamation or zero charge. Every generated identity is checked for reuse
before reaching the pool. Exhaustion and all other errors fail immediately.
This wraps only allocation, including allocation inside the tools request;
it never repeats access, a tool call, a turn or a case. It adds no wait, sync
or deadline. The three direct allocation sites and the tools request are the
complete S7 inventory in this fixture; S8 and S10/S11 remain separate.
At the tools request, fixture assertion exceptions become a generic `ok: false`
result, which fails `REFERENCE_TOOLS_NATIVE_RESULTS`. Receipt order distinguishes
exhaustion (`worktree-allocation-cleanup-proven` with no subsequent
`worktree-allocation-deferred`) from failed cleanup (`worktree-allocation-refused`
only).

### Repository efficiency

Case 19 ([#3513](https://github.com/schlessera/brain-kit/issues/3513),
`reference-efficiency.ts`) measures what repository acquisition and managed
worktrees actually allocate. The workload is a generated Odysseus
repository: 2,000 short files, three incompressible 2 MiB charts, a submodule
gitlink and an LFS-style pointer, then changed commits. The real reference
service, transport workers and worktree service run against the
pool through the served manager. Each step writes one row to
`reference-efficiency.json`, which names the kernel, btrfs-progs, Git, Bun and
candidate (`BRAIN_PROOF_CANDIDATE`, the host checkout's `HEAD`, with `+dirty`
appended for a modified tree).

Every row records the pool's own accounting basis. `chargedBytes` is the
unique physical allocation across data, metadata and system, replication
included. Each sealed root's `ownerBytes` is its simple-quota first-owner
charge. Writable worktrees and staging roots have no owner charge until they
are sealed, so their comparisons use the census's exclusive extents.
`pendingBytes` and `availableBytes` are the admission reservations. A
`btrfs filesystem du` census reports total, exclusive and shared extents per
path. Git's `count-objects` is recorded as logical object size only; no
logical size or sum of `st_blocks` is reported as unique usage. Every row also
carries `io`: the pool loop device's block reads and writes from
`/proc/diskstats`, and this process's own I/O with its reaped transport
workers from `/proc/self/io`, both since the previous row and after a `sync`.
Cold, warm and refresh rows add `peak`, the highest combined charge and
reservation sampled every 50 ms while the step ran. The run checks:

- **Reuse.** A repeat read inside the refresh window, and an unchanged
  refresh after it, reuse the one source root and allocate at most 256 KiB.
  Four concurrent readers of a changed revision join one refresh, which
  creates exactly one root.
- **Sharing.** Two managed worktrees from one source add less than a tenth of
  the source's charge, and most of their extents stay shared. An edit and a
  local commit charge only the edited worktree, and the release keeps the
  commit as unpreserved work.
- **Refresh.** A changed refresh snapshots the previous root, so it charges
  the new objects and changed checkout. That is less than half a cold
  acquisition, never a re-clone.
- **Copy paths.** A same-filesystem `--reflink=always` copy charges under a
  quarter of a `--reflink=never` copy. A reflink onto another filesystem
  fails, and the automatic fallback allocates every byte. The turn data tree's
  best-effort `COPYFILE_FICLONE` copies fall back the same way.
- **Sharing loss.** `git repack -a -d -f` in a worktree, or a linked
  `git worktree add` inside one, allocates its objects or checkout as new
  extents charged to that worktree alone.
- **Write-time EDQUOT.** A worktree writing past its allowance is refused by
  `write()` with `EDQUOT`, charging neither its sibling nor its source. A
  commit larger than one operation's allowance is refused inside the refresh
  fetch, with Git's quota error. Past the refresh window the previous commit's
  validation has also lapsed, so no stale copy may be served: the request
  rejects as `capacity`, the previous root is neither served nor withdrawn,
  and the staging root is released and reclaimed.
- **Cancellation.** A refresh whose only requester leaves once its staging
  root is writable rejects as `cancelled`, publishes nothing, and its staging
  root is released and reclaimed.
- **Crash and restart.** A second app instance on the same database
  (`reference-efficiency-crash-child.ts`) is killed with `SIGKILL` while its
  staging root is writable. The manager keeps that root writable and charged.
  The next instance's startup `recover()` releases it, retains nothing and
  keeps the previous source, and the space is observed reclaimed. The changed
  refresh then runs on that restarted instance.

Repository features, as the transport handles them:

| Feature | Behaviour |
| --- | --- |
| Clone depth and partial clone | Every fetch is the complete history of one ref: no `--depth`, `--filter` or `--reference` object borrowing, so no lifetime depends on another repository. |
| Submodules | Not fetched. A gitlink checks out as an empty directory. |
| Git LFS | Not fetched. No LFS filter is configured, so pointers stay text. |
| Linked Git worktrees | Possible inside a writable worktree. They share its object store but not its checkout extents. |
| Repack and GC | `gc.auto = 0` in every reference repository, so nothing repacks automatically. A manual repack loses extent sharing with the source. |
| Retained owners | Simple quotas charge shared extents to their first owner. A snapshot's inherited extents stay charged to the source root until both are deleted and the space is observed reclaimed. |

The assertions combine structural ratios, which a full copy or an avoidable
checkout would break, with absolute tolerances in `EFFICIENCY_TOLERANCES`.
The tolerances were set from the first hosted baseline, with its measured values
beside each. They bound growth; they are not promises of zero metadata cost.

### Integrated app proof

`bun scripts/prove-reference-pool.ts --integrated [--backend=claude|--backend=pi]`
runs `reference-integration.native.ts` in the same container on the same owned
volumes, with a 4 GiB store so the app's 2 GiB free-space floor holds
([#2751](https://github.com/schlessera/brain-kit/issues/2751)). For each
backend, the real app runs as UID 1000 against the native manager and its
reference pool. The owner grants a local Odysseus repository of 1,200 files
through the principal route. A scripted offline model then drives three turns
through the backend's own reference tools. Pi uses its actual SDK session and
`bash` tool. Claude calls its adapter's in-process MCP server and runs each
turn's commands in one production-launched worker; the Claude CLI itself is not
executed. The steps are in `reference-integration-steps.ts`:

1. Acquire and inspect shared source, request two worktrees, release one unused.
2. After the remote's `main` moves, access the kept worktree, read the moved
   source, edit the worktree and renew it.
3. After the remote fails with a transport error, read the stale fallback and
   release the edited worktree.

The proof asserts each result, the turn journal and scope facts, automatic
removal of the clean worktree, and the owner's removal of the retained one
through the host-only hygiene review. A user-owned `workspaces/` repository
must be left untouched. For Pi it holds every provider request's tools, system
and earlier messages byte-identical. For Claude it holds the system-prompt
option and the assembled MCP roster. It is not part of the default runtime
cell.

The repository carries three incompressible 2 MiB charts beside its books, so
Git objects and checkout both hold real data
([#3513](https://github.com/schlessera/brain-kit/issues/3513)). The first turn
ends with a warm read of the same source. Throughout every turn, from its
message to its settled idle status, the parent samples `GET /api/health`
every 100 ms and a WebSocket `ping`/`pong` every 200 ms. It also samples the
pool's peak physical allocation every 100 ms, from the data, metadata and
system `disk_used` in `/sys/fs/btrfs/<fsid>/allocation` rather than through the
manager, so the sampling never queues behind the app's own pool calls. It
reads the pool device's block I/O per turn. The child times each reference tool call at the model
boundary: one in-process MCP call for Claude, and for Pi the span from the
scripted answer naming the step to the request carrying its result.
`reference-integration-latency.json` records the samples' p50, p95 and maximum,
the elapsed times and the kernel, btrfs-progs, Git, Bun and candidate
identities. Every health probe must answer and every ping must return its
pong. The warm read must add no source root and be faster than the cold one.
Latencies, elapsed times and the first turn's peak are held to
`INTEGRATED_TOLERANCES` in `reference-integration.native.ts`. Those bounds
come from a hosted `runtime_host` baseline of two cells per backend, and the
worst measured value is recorded beside each bound. Pi's warm-read bound is
wider than Claude's. Pi's time includes its agent loop's round trip through
the offline provider, while Claude's is the MCP call alone.

The container has no network, `no-new-privileges` and only `SYS_ADMIN`,
`MKNOD`, `DAC_OVERRIDE`, `FOWNER`, `CHOWN`, `KILL`, `SETUID`, `SETGID` and
`SETFCAP`. It deliberately omits
`SYS_RESOURCE`, so `quota_override` cannot be set; the unit suite covers that
refusal. Receipts, including measured physical-to-owner ratios, are kept under
`tmp/reference-pool-proof/`.

## Owned-loop failure observations

The loop1790 fixture retains monotonic cleanup boundaries in `native-fixture.json`.
Only an EBUSY raised by the removal helper after its bounded policy fails launches
the isolated collector. A recovered EBUSY remains in `removeReceipt` without
launching collection. The remove-enter/return/error boundaries bracket the whole
helper call; individual attempt offsets remain in its receipt. Initial identity
capture failure retains the helper's unretried removal path.
The fixture waits up to two seconds, then sends SIGKILL to its process group and
waits at most another 200 ms. This bounds the fixture's wait, not the child's
lifetime: uninterruptible proc I/O can outlive SIGKILL. The receipt reports that
lifetime as unknown rather than waiting indefinitely or claiming termination.
The collector samples sysfs before and after at most 128 container-visible PIDs,
with 16 KiB reads and 16 relevant mount facts per PID. Btrfs mountinfo normally
uses anonymous `0:NN` device numbers; ownership also matches either exact owned
loop source name, after decoding mountinfo's four supported escapes. Only a
boolean is exported. Mount paths/options and backing filenames stay private.
Unknown permissions, vanished entries, malformed mounts and truncation remain
explicit. Sampling never opens the loop, retries removal or replaces its error.

CI starts an independent optional `brainloop_*` mono-clock trace instance.
Two probes, `lo_open` and `lo_release`, use kernel-resolved BTF argument/member
syntax, following the existing dead-root tracer and the
[kernel probe documentation](https://docs.kernel.org/trace/kprobetrace.html).
Both events and both stack triggers filter to major 7 / minor 1790 before enable.
Registration is attempted without an ftrace-list gate. Only rejected
registrations consult a bounded exact-symbol scan, as an inconclusive hint.
Rejected writes retain phase, errno and only fresh exact-command error context,
including its caret. Kernel error text is a hint rather than a syntax or
platform verdict. Both CI diagnostic steps are nonfatal; lifecycle failures emit explicit
availability-failure records even if receipt writing fails. Stop freezes and salvages bounded trace output before disable, unregister or
receipt reads. It attempts all owned cleanup steps even after a failure, retains
the original failure, and records success only after every step succeeds.

`owned-loop-trace.json` retains availability; `owned-loop-trace.trace.json`
retains up to 4 MiB of ring text and a truncation flag. The ordinary always-run
runtime-host artifact collects both. No userspace BTF tool, pointer offsets,
ioctl probe or global reset is involved. Dead-root input and classification
remain independent. Fixture remove boundaries supply errno and monotonic time.
Open/release activity and stacks can support opener attribution; entry attempts
and overwritten ring records do not provide an exact opener count. Sysfs backing
attribute presence helps distinguish a still-bound loop from one cleared and
then reopened; a later sample cannot establish the state at the failed ioctl.
Neither state identifies its holder by itself.

`bun run test scripts/tests/owned-loop-evidence.test.ts scripts/tests/identity-native-fixture.test.ts`
runs file-only protocol controls and fixture composition checks. Each rewritten
identity fixture embeds the pure timeout helper and executes its configuration
prefix in a separate directory without neighboring helpers, before any native
filesystem setup. These controls
are not kernel admission. Controlled held-descriptor/release proof and actual
runner admission still require the reviewed privileged offline native harness;
neither establishes historical attribution for #2420.

The `kprobe_events` writer uses `os.open(O_WRONLY | O_APPEND)`, one `os.write`
and `close` for both registration and unregister. It never opens that file in
Python append mode: CPython FileIO seeks to SEEK_END during append-open, while
tracefs seq_lseek rejects it with EINVAL before parsing a command. It never
creates or truncates that global probe file. This explains a collector failure;
it does not establish that the kernel accepts the loop probe expressions.

Each write records bounded error-log before/after digests and observed-empty or
unreadable status. Only exact-command context is retained, with addresses and
absolute paths redacted; unrelated global definitions are not exported. Probe
registration also retains its owned command readback and event format before
admission. File controls explicitly model append-open SEEK_END at Path.open,
parse commands only on write and preserve foreign definitions through removal.
They do not prove real tracefs behavior; the next reviewed runner must measure
write, readback and format admission before running any product proof.

## Owned hosted-fixture loop removal

After exclusively creating loop1790, the hosted fixture captures the device-node
and sysfs-entry identities. Each removal attempt checks those identities, the
sysfs mapping, zero size, absence of loop/backing attributes and holders, and
absence of the owned mount. Btrfs mount checks include both owned source aliases
because its mountinfo device number can be anonymous. Validation never opens the
device. Only EBUSY permits another attempt: 20 ms spacing, at most 50 total calls,
and a one-second monotonic budget from the first EBUSY return. This policy cap
is not a guaranteed host-opener settling time. Existing test deadlines stay fixed.

Receipts retain the first EBUSY and every attempted ioctl, using nanosecond
offsets rather than host-uptime timestamps. Both healthy and expected-failure
controllers require a validated successful removal receipt and no cleanup errors.
If initial identity capture fails after exclusive creation, cleanup preserves
main's single unretried removal attempt and the invocation remains failed.
Once identity capture succeeds, changed or vanished identity refuses further
removal. Exhaustion retains the original EBUSY as failure.

The kernel refuses removal of bound/open devices. Userspace checks cannot close
the allocator-selection or foreign remove/re-add window between validation and
ioctl. This fixture retains its exclusive-minor disposable-host model; retries
extend that existing window. File controls prove protocol and refusal behavior,
not real kernel timing or elimination of this residual risk.


The path matrix also runs against comparison sources that predate index scope
metadata. It always returns the 0/1/20/200 timing cells and loaded-history cells;
only the separate index-capacity probe is reported unsupported when the older
scope summary has no index ceiling. It imports no new product runtime symbol to
select that probe. Each physical hold includes absolute clock boundaries, and
the fixture annotates existing `observe_record` traces with committed sequence
deltas. Cell phase tables select the observation that actually committed the
paths, including a periodic observation before the tool's zero-path capture.
The full physical freeze remains the measured denominator; any other work in
that shared window remains visibly unattributed.
