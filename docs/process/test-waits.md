# Deliberate waits in tests

Every delay beyond computation and IO needs an assertion, a completion condition
or a temporal boundary. A production interval does not justify spending that
interval in real time in its test. The controlled-clock ruling in
[#1855](https://github.com/schlessera/brain-kit/issues/1855) preserves production
policy and changes how tests advance it.

## Choose the observation before choosing a duration

| Wait role | Required proof | Clock or completion control |
| --- | --- | --- |
| Unconditional settling sleep | The operation whose completion matters, including later asynchronous work | Await its acknowledgement, saved revision, rendered state or completed finite animation; then measure stable geometry. |
| Production timer | Actual registration, before/at/after boundary, reset and cancellation | Advance a test clock through registered production callbacks. Assert default values independently; do not call the outcome directly or merely substitute shorter constants. |
| Debounce | Nothing before the deadline, latest edit after it, cancelled work cannot return | Controlled time plus completion of real promise/IO work between advances. |
| Animation/media progress | The browser has actually produced the frame/chunk/commit that the assertion observes | Animation lifecycle and decoded/persisted media events. JavaScript fake time does not advance audio capture or browser compositor/process time. |
| Negative observation | An asynchronous forbidden action had a real opportunity to occur and did not | Advance every relevant timer or await a causal completion barrier. Immediate absence, intermediate DOM state, or a held promise alone is insufficient. |
| Condition polling | A named event or state appeared | Exit on the condition; record actual iterations and elapsed time. The polling interval is latency granularity, not the whole test cost. |
| Failure maximum | An operation did not hang forever | Keep a failure deadline, sized for the worst case: it is a [watchdog](testing.md#watchdogs-and-product-timings), raised when it trips on a slow run. A losing timeout branch contributes no awaited deadline duration; clear it on completion. |
| Fixture hold | A native worker remains alive until released/cancelled | Count actual hold time and termination, not the advertised sleep. Retain process-boundary cancellation and cleanup. |

Keep real IO and event processing between clock advances. A fake clock must not
race past a native socket reply or a storage transaction and manufacture a
failure. Observe that reply on the receiving side, after its production handler,
before advancing again. Restore complete property descriptors on teardown;
dispose browser contexts and native workers even when assertions fail.

A real-time exception states the failure mode controlled time cannot reproduce,
a minimum justified observation window with its operational basis and chosen
margin, and its execution domain. State the relevant native opportunities or
completion boundary. One successful run or a mutation delayed by 250 ms does not prove that 500 ms
is the shortest reliable window. Keep native process freeze, browser navigation/download denial, media encoding and pointer
proof native. Expensive elapsed-time confirmation follows the execution-tier
policy in [testing.md](testing.md#required-proof-for-a-pr); it is not silently
removed from required proof.

## Attributed source inventory

The [source-site inventory](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-sites.tsv) records immutable source
`5dc2595ca07042f2e2024c95bbc361f31637559f`: 597 executable-shaped call-site **lines**
in 248 files: 435 default, 84 runtime, 71 browser/layout and 7 experiment. These
are search domains, not disjoint CI jobs: runtime files can also be part of Bun's
default discovery. A line can contain multiple calls, a helper can be called many
times, and embedded child source is included. This census is not an execution
count, a duration sum, or a claim that every site needs changing. It excludes
mere type references and records the matching source so classifications can be
checked. Each row records the enclosing assertion or helper owner, its role (multiple
roles where the helper serves several contracts), and the neighbouring source
basis. Failure races and embedded child programs are distinguished from awaited
observation windows; fixed-count event-loop yields are not condition polls. All
execution counts and actual elapsed times in this source snapshot are explicitly
unmeasured. Focused execution receipts belong in the delivery PR. Named aliases (`wait`, `settle`, `pause`, `delay`) must also be followed
to their callers when measuring a file; counting their definitions once is wrong.
The [reviewed role annotations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-role-corrections.json) correct
specific historical classifications without changing that snapshot's source
identity. [Executed observations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-observations.json) keep each
measurement's checkout and file hash separate from the search inventory.

Reproduce the candidate search with `git grep -n -E
'setTimeout|Bun.sleep|waitForTimeout|sleep\(' <sha> -- tests experiments
':(glob)packages/*/tests/**'`; retain executable-shaped calls in TypeScript and
JavaScript. Inspect the surrounding test and callback before attributing a role.
`timeout: 15000`, test budgets and fixture hold loops do not establish fifteen
seconds of successful execution.

The following inspected families explain the actionable cost and the important
exceptions. Unmeasured means no saving is claimed.

| Source / assertion | Attributed role and retained proof | Completion control / native boundary |
| --- | --- | --- |
| SDK `ws-client-liveness.test.ts`, idle/reply/backoff cases | Production timers and negative windows; real registered callbacks, default 15000/5000 ms, early/at boundaries, reset, foreground, wrong nonce, retired sockets, close cancellation and explicit configuration | Fixed elapsed waits replaced by controlled time; fake socket remains the unit boundary. |
| Browser `answer-delivery-runtime.test.ts`, Liveness B | Default timer configuration through the real root/client, Chrome socket route, healthy correlated pong, no premature replacement, missing-pong replacement, replacement hello and actual session history resync | 35000 ms logical timer progression is controlled; native events are awaited separately. No native media or child clock is advanced. |
| Browser `answer-delivery-runtime.test.ts`, lost receipt | Actual default watchdog registration, before/at delivery, same-submission status query, accepted receipt cancellation and correlated native pong | Page logical time owns the 5000 ms policy; the original host-wall elapsed assertion is explicitly redistributed. Native socket/storage/locks and original delivery/settlement oracles remain. See [receipt watchdog evidence](#receipt-watchdog-registration-and-native-completion). |
| `connection-continuity-runtime.test.ts`, repeated recovery | Registered reconnect backoffs, finite rendering and per-site native negative-observation horizons | Rendering preparations use actual ready/streaming composer state and fonts/finite animations/stable geometry. The two old-slot snapshot preparations await fresh scoped native idle, and the two newer-turn preparations await current-socket resync completion plus finite rendering, and the three held-snapshot recoveries await current draft acknowledgement and held-read admission. Snapshot drop preparations retain native offline/status/banner checkpoints and use finite rendering; released already-accepted queues on held running turns use native per-payload receipt minima and finite rendering; scene drop/recovery, scroll and terminal/history observations retain justified 500 ms native horizons; IME start/commit retain 1000 ms to cross the 800 ms host-save debounce; add final scoped-status/replay, released-queue and native wheel barriers. Held-history races keep their explicit release/status barriers. Both viewport paths and all ten cycles remain; theme-only copies follow the [central continuity assertion map](theme-parity.md#connection-continuity-runtime-matrix). |
| `html-preview-runtime.test.ts`, escape attempts | Positive navigation and every original denial attempt retain native completion evidence and original escape assertions | Exact destination load for self-navigation; original call return plus native correlated denial for popup/form/top. Downloads require complete native tracing with the sandbox-denial event inside the exact anchor call on the same document and renderer thread. Missing evidence fails; actual escape reaches original assertions. Delayed-call, premature-completion and real-policy mutations cover the boundaries. |
| Same preview file, raw endpoint | The former 500 ms wait is removed; explicit native `load` retains the original inline-script marker assertion | The actual served-CSP mutation fails that unchanged marker at the load boundary, and restoring CSP passes. See the [raw-load experiment](#native-child-completion-and-deadline-snapshots) and its [source-bound evidence](evidence/test-wait-native-child-observations.json). This does not shorten the separate denied-action windows. |
| `turn-scope.test.ts`, long Bash loop | Registered 15 s host observer is controlled; independent 20 ms observer, 50 ms writer and freeze windows remain native | [Scope observer proof](scope-observer-proof.md) retains actual dispatch, overshoot, confirmed freeze and copied-snapshot counts. Before capture, at least eight native observations span 150 ms; the final 150 ms no-progress window requires at least five ticks. Other scope cases retain their own timing obligations. |
| `draft-client.test.ts`, device-only/unsupported/conflict/retry | Actual debounce/retry timers and negative upload windows advance logically | The scheduler retains before/at-boundary, reset and cancellation observations. Real request/body promise completion is observed between advances; all original negative horizons remain or extend. Native completion turns are separate from logical milliseconds. |
| `ghost-text.test.tsx`, nine arrival settlements | Actual `useArrival` callbacks at the unchanged 600 ms default; 599/600 ms DOM, identity/state, restart, StrictMode and cancellation assertions | [Ghost handoff boundaries](#ghost-handoff-boundaries) use logical time with native React commits. Storybook and Chromium retain CSS opacity, geometry and elapsed animation proof. |
| `draft-runtime.test.ts`, consumed host draft | Exact accepted saved revision and real host consumption replace the final fixed observation; both native clients stay live | All original native assertions remain. Registered-client cases separately cover retired saves, stale reads and clean second-client deletion across actual save callbacks and backoff horizons. This fixture does not bind account-local persistence; see [the source-specific proof](#consumed-host-draft-completion). |
| `ws-session-recovery.test.ts`, stalled backend lookup | Actual 3000 ms recovery registration and callback delivery advance logically in the named case only | The empty backend and its wrapper complete before advancing; silent reads stay pending at 2999 ms and fail at 3000 ms. A winning aggregate can leave losing bounded probes pending. Timed-out backend reads remain reusable because they have no cancellation API; teardown releases fixture reads, drains wrappers and restores descriptors. Native finalization, admission and revocation cases retain their existing clocks. |
| `recordings.offline.tsx`, hard duration cap and chunk drain | Native media progress, persistence and temporal limit correctness are distinct | [#1853](https://github.com/schlessera/brain-kit/issues/1853) owns their separation; 600 ms chunk waits are not automatically the ten-minute cap. Preserve real encoded/playable audio and committed boundaries. |
| `association-signout-runtime.test.ts`, 1100 ms capture and 300–600 ms post-release windows | Native media vs negative late-writer/deletion observation | Unmeasured. Await actual chunk commits for capture; a deletion window needs writer completion plus all delayed callbacks before it can be removed. |
| `auth-expiry-runtime.test.ts`, 400 ms entrances and 1800 ms post-restore observation | Login entrance settling vs no delayed navigation/restored-state observation | Unmeasured; no common shortened timeout is selected. |
| `parallel-sessions-runtime.test.ts`, 300–1000 ms observations and polling | Mixed no-send/security windows, pointer holds, readiness and socket completion | Unmeasured. Preserve the distinct pointer/auth/backend assertions; source literals are not summed. |
| Render/store suites' 0–30 ms ticks | Event-loop or React-effect drain; some are delayed negative checks | No large-duration claim. Prefer actual effects/receipts where available, preserving later forbidden work. |
| Native worker fixtures with 60000/120000 ms sleep, shell hold loops | Hold until cancellation, not a mandatory full wait | Count actual child lifetime; assert termination/exit and retain independent native witnesses. |
| `experiments/measurement-results.test.ts` | 1 ms byte-wise stdout chunk spacing and 10 ms post-write observation; 5000/500 ms child watchdogs | Experiment-only; watchdogs are maxima. No product-proof migration or measured saving. |
| `experiments/turn-surface-stdout.test.ts` | 25 ms delayed SDK-facing reader; child emits a second frame after 150 ms | Real stdout completion/order; retain child transport and exit. 150 ms is fixture scheduling, a candidate for an explicit release barrier, not a timeout claim. |
| `experiments/pi-schema-measurement.test.ts` | 60000 ms child-kill watchdog | Failure cap only; not a minute of mandatory waiting. Keyless harness only, no provider call. |

Other costs found in this census are not permission for a broad rewrite. Review
the enclosing assertions and file a bounded task before changing another family.
Existing issues #1242 (PDF effect readiness), #1685 (hygiene layout readiness),
#1837 (repeated build attribution), and the recording/matrix children retain their
ownership rather than being duplicated here.

### Re-census of later files

The inventory above is a snapshot. Waits added after it are held to the same
rule ([#3332](https://github.com/schlessera/brain-kit/issues/3332)). The
[re-census](https://github.com/schlessera/brain-kit/tree/a13f2247adcc3946d44c023553ff662e926143ea/scripts/measurements/wait-census-3332-2026-11-02)
runs the same expression at `3984040f199cbadbee6e4ce3f1beff816b68dc36`. It
classifies every match in files that do not match at the inventory source
(604 lines in 204 files) as justified, replaceable or not a wait. The
classification is rule-based and does not count executions. A slice that
replaces waits re-reads each enclosing test first, and its pull request records
any reclassification and its mutation receipts.

| Source / assertion | Attributed role and retained proof | Completion control / native boundary |
| --- | --- | --- |
| `private-index-cache.test.ts`, idle expiry and active-base skip | Registered idle timers, armed and delivered while a turn holds the base; expiry still applies once the turn finishes | `privateIndexClock` is passed to the cache as its `now` and `timers` options; nothing global is replaced. Checkpoints, files and the held delta stay native. |
| Same file, advance/close ordering | The advance holds the base's queue before a turn arrives; close stops a delta or run that has actually started | The bench's `entered`/`running` signals replace 50–100 ms sleeps. Dropping either await reorders the outcome. |
| `reference-source.test.ts` and `reference-tools.test.ts`, admission, eviction and exposure ordering | Each step starts after the scripted fetch, admission or held pool call it depends on; a cancelled fetch's reservation is released only after its teardown | Conditions on the scripted transport and pool replace 5–20 ms sleeps. A held teardown barrier replaces the 30 ms `settleDelayMs` latency. The collaborators are in memory, so one macrotask turn runs all work up to the held barrier. |
| `application-index-timing.test.ts`, deferred index update | Twenty writes return before a slow index update; one targeted update covers them | The update is held until the writes are measured, instead of sleeping 1500 ms. On a route where a write waits for it, each update still takes 1500 ms and the median assertion fails. |
| `chat-lifecycle.test.ts` and `writer-gate-offloop.test.ts`, work queued behind a held writer | The retirement, or the host downgrade, is posted to the real write worker before the racing step | A `Worker.prototype.postMessage` observer replaces 20–50 ms sleeps and fixed timers; the descriptor is restored after each case. |
| `write-worker.test.ts`, app writes against a running procedure | The worker is inside the held procedure before the app writes | The probe sets an `entered` flag that the test awaits with `Atomics.waitAsync`, instead of sleeping 20–50 ms. |
| `native-brain-leases.test.ts`, `storage-offloop.test.ts` and `turn-egress.test.ts` | A lost reply after a newer release started; failures settled before close; a pending taint | The newer release's arrival, one macrotask after the synchronous tick, and a bounded taint poll replace fixed 20–100 ms waits. |
| `worker-steps-event-loop.test.ts`, a supervisor lost during a status request | The request is outstanding when the supervisor is lost; its late answer neither settles again nor releases the broker | The status step is held open, so the request is outstanding by construction. The test releases it and awaits its answer, instead of sleeping 150 ms and then 200 ms. |
| `maintenance-worker-kill-child.ts`, every thread confirms its stop | A non-leader thread that reports itself running delays the snapshot until it confirms | The thread reports running for exactly two polls, instead of until a 10 ms timer fires. The zero-delay heartbeat timers in the fork-ordering cases are the observation: they prove that stop confirmation yields. |
| Claude `worker-cleanup.test.ts` and `worker-stdio-release.test.ts`, reservation and settlement held | The reservation stays charged, and settlement waits, while only the held close or release remains | The state handle's real close is observed, or the release request is polled for. One macrotask then runs any continuation, instead of 20–50 ms windows. |
| ui-react `runtime-hook-phases.test.ts`, pending output | Exit and stderr completion are reported while stdout is held | A condition on those two records, then one macrotask, replaces a 20 ms window. |
| Root `build-concurrency.test.ts`, optional dependency before its consumer | A consumer never compiles before its optional dependency, despite a peer cycle | The dependency's compiler wrapper holds until a peer has finished and its slot has been refilled, instead of sleeping 500 ms. A consumer started in that slot compiles, and fails, while the dependency is held. |
| Root `helpers/planning-observer.ts`, first sampler reading | The sampler has a reading before the observed call blocks the main thread | The sampler posts `ready` after its first reading. The observer awaits that message, instead of one 250 ms interval, with the existing stop budget as its failure maximum. |
| ui-server negative observations behind a real write-worker hold (`drafts-settings-offloop`, `inbox-writes-offloop`, `retry-proposal-offloop`, `storage-offloop`, `storage-scan-offloop`, `writer-gate-offloop`) | The queued commit, and everything after it, has not run while an earlier probe call holds the worker | The worker answers in submission order on one port, so the test reads its main-thread flags when the hold answers, instead of after a 20–50 ms window. Rows the worker commits to the database file are read while the hold is still running, because once it answers the worker may already be committing. |
| ui-server negative observations behind an in-memory hold (`app-writes-offloop`, `drafts-settings-offloop`, `push-drain`, `native-journal-observer`, `private-index-stdio-release`, `reference-source`, `reference-tools`) | Settlement waits for the one held write, release or acquisition | The test waits until the held step has started, then one macrotask runs every continuation that does not wait for it, instead of 10–50 ms. |
| `http-mount-timers.test.ts` and `live-history-adapters.test.ts` | Cancelled native timers never fire; no history frame precedes the first input | A live control timer due after the cancelled ones, and an input frame on the same ordered socket, replace 60–80 ms and 20 ms windows. |
| Failure maxima, reason in source | `app-http-drain`, `app-metadata-cancellation`, `close-cancels-shared-runs`, `dialogue-storage`, `reference-source`, `reference-tools` and `write-worker` races whose expected outcome settles first | The deadline branch is never awaited on success. |
| Negative windows kept, reason in source | Writer-gate waiters in `host-fallback-gates` and `schedule-ignore-admission`; the `reference-writes-offloop` `pending` helper; app shutdown in `app-writer-cleanup`; the replayed tombstone in `contextual-refusals`; the `relayed-runtime-traffic-probe` exit window | A gate waiter polls every 5 ms and reports no refused attempt. The `pending` helper's callers read database rows that must be read inside the hold. A marker request for the replayed tombstone would start its own turn and change the counts. The shutdown windows cover real-IO round trips that correct code never completes, so no event marks them. |
| Kept real time, reason in source | `native-identity-inspector` abort during a blocking FIFO open; geo `routing` admission-write latency while the transport deadline is armed; the delayed-fsync spies in `native-observation-storage`, `transcript-archive` and `native-observation-settlement` (event-loop liveness under slow IO) | The inspector's blocked state has no portable signal. The geo latency and fsync delays are the stimulus itself. |
| ui-react `share-review/commands.ts`, review admission refused or retired | A failed copy, another account, a live owner in another tab, a racing tab or an expired record never admits review | The fixture counts its share-review lock requests and their settlements; a request that admits stays open. The command waits until a request made after a mark has settled, or a review is admitted, instead of 1.2–1.5 s. The racing loser waits for an attempt made after the winner admitted. Where the account's review rows and stashed originals are empty or sealed, nothing can be admitted, so no window is needed. Dismiss waits for the queue to empty, which follows the durable delete. |
| Same file, a lost response | The upload's response opens, then loses its body, so Chromium cannot retry it transparently | The socket closes from the write callback of the partial body, instead of 50 ms later. Closing before the flush lets Chromium retry, and the case fails. |
| ui-react `storage-guidance.layout.tsx`, late and refused responses | A response for the prior account or a replaced root never replaces current evidence; a refused route never opens Settings | The fixture counts the responses it answers and the bodies the consumer reads. The tests wait for the held response to be read, or for the route's refused read to be answered, instead of 50 ms. The route change is committed with `flushSync`, so its open decision has run. |
| ui-react `transcript-qualifiers.offline.tsx` and `conversation-controls.offline.tsx`, tooltip and reply holds | Escape keeps a qualifier hint hidden; the pointer can rest on a hint; short playback gaps keep Speaking | The qualifier's 300 ms show and 150 ms hide timers, and the strip's 300 ms reply hold, run on vitest's fake `setTimeout`. The tests advance them or run every pending timer, instead of 350 ms windows and real gaps. |
| ui-react `conversation-endpoint`, `conversation-consent` and `conversation.offline.tsx` | No speech block arrives after the drain; consent alone, or a pending opening after Mute, never reopens capture | The first audio frame below the speaking threshold follows every queued speaking block, instead of a 200 ms drain. Frames are handled on delivery and a capture calls `getUserMedia` synchronously, so the consent cases read the open count once epoch 2 is applied, or at once, instead of after 100 ms or 30 ms. |
| Kept, reason in source | ui-react `recording-limits` source starvation; the drains in `dialogue-browser-server` and `contextual-conversation-browser-server` | The starvation is the real-time stimulus. The fixture drains only pace or batch frames: tests poll step replies for every outcome. |
| Reclassified, no change | `hygiene-lifecycle-command` 234 (cancellation-safety release cap); `storage-server-command` 39 (startup failure maximum); `liveness-clock` 53 (the page timer under the controlled clock) | Each is a maximum or the timer under test, and its reason is in source. |
| Claude `worker-event-loop.test.ts` and Pi `worker-stdio-release.test.ts`, a turn abort and a withheld stdio release | A worker survives its turn's abort; a turn stays pending while its last teardown step is withheld | The abort listeners run inside `abort()`, and everything after the withheld release runs in-process, so one macrotask replaces the 300 ms and 100 ms windows. |
| ui-sdk `worker-steps-event-loop.test.ts`, identity polls and a rejected release | A timer fires while an identity poll is outstanding; a rejected release is handled | The awaited status request stays outstanding until the 1 ms ticker has fired, instead of 30 ms. One macrotask lets Bun report an unhandled rejection, instead of 20 ms. |
| Negative windows and stimuli kept, reason in source | Claude `worker-event-loop` broker close; Pi `early-cancel-lifecycle` temp close and `worker-stdio-release` late descriptor close; ui-sdk `identity-broker-qualification.native` pulse spans and `worker-steps-event-loop` blocking hold and `settledWithin`; root `build-concurrency` live-peer window and `test-invocation-lifetime` orphan window | The broker close, the native temp close and process exits have no event outside the turn, and awaiting one would attach the handler whose absence is checked. The pulse file is the only witness that a writer outside the listed PIDs stopped. The blocking hold and the late close are the stimulus. The `build-concurrency` window opens only after the failing compiler has exited. |
| ui-server `private-index.test.ts`, the first type-selector turn after server start | The turn's peer-plan wait admits it once the server-start writer finishes, rather than refusing | The gate worker answers in submission order, so a peer check submitted after the wait's first check marks the point where the wait has seen the writer. The writer is released then, instead of 300 ms after the wait starts, and the wait must settle after the release. |
| ui-react `untrusted-marks-runtime.test.ts`, an unsupported server | No cue, control, unknown note or entry row is drawn | The window starts once the detail and list lookups have been answered with the generic 404, instead of when the toolbar appears. An unsupported server draws nothing, so no element marks the answer as rendered; the 200 ms window stays, with that reason in source. |
| ui-react `conversation-controls.offline.tsx`, the pointer resting on the attach tooltip | The tip stays visible while the pointer is on it | A tip that lost its host's hover runs a 150 ms visibility transition to hidden. The test reads the style, then awaits the tip's running animations, instead of 300 ms. |

The second re-census runs the same expression at `a63e564f02f9b1ab0462bb0ac02dbf8ea6eacee7`. It covers the 66 files that started matching after `3984040f` (128 lines), and the 35 lines added since then to files that already matched. The [bundle](https://github.com/schlessera/brain-kit/tree/e3b6a50630f7dc04322af2ec609af8982a4ec8e1/scripts/measurements/wait-census-3332-2026-11-08) records both lists, the rule-based classification and the reviewed outcome of every row the rules called replaceable or a negative observation.

| Source / assertion | Attributed role and retained proof | Completion control / native boundary |
| --- | --- | --- |
| core `compute-cli.test.ts`, a signal while a job starts | The signal is recorded while the job is still starting, and the run settles cancelled | The test reads the child's stderr until its handler logs the signal, then opens the stage gate, instead of 200 ms. |
| core `compute-ops.test.ts`, the background driver | A running job stays tracked after each visit; `stop()` during a visit ends visiting | A wrapper on `status` counts answered visits. The test checks after each answered visit, and stops right after one, instead of 30–40 ms. The windows after settle and after stop stay, with their reason in source: no event marks that no timer is armed. |
| core `compute-race.test.ts`, racing admissions | Exactly one of six racers is admitted | Each racer prints `ready` before it polls for the barrier; the barrier is written once all six are ready, instead of after 300 ms. The runner's 50 ms ledger gap stays: it is the stimulus that widens a broken lock's window. |
| ui-server `apify-runs`, `attachment-sweep`, `attachment-extract`, `attachment-reads-delivery` | Racing processes hold the ledger; concurrent uploads hold their reservations; cancel reaches a running extract; a read follows the hello | Ready files from each race child, a poll on `attachment_reservations`, a `Bun.spawn` observer (descriptor restored) and a `ping`/`pong` barrier replace 20–300 ms windows. |
| ui-server `compute-host`, `contextual-status`, `relay-recording-settlement`, `safety-ledger`, `session-run-stages`, `ws-turn-budgets` | In-flight calls finish before cancel settles; no provider acceptance before durable admission; a relay waits for its own egress recording; backend contact waits for safety admission; the turn timeout drains; a late response returns with every report submitted | The host's `clock` option, a marker on the same ordered socket after one macrotask, an egress wrapper recording `admit()`, a pending-count poll plus a contact-time check, the controller's `abort` event and the report count at return replace 5–200 ms windows. |
| Kept, reason in source (ui-server) | `contextual-status` after the provider socket closes; `tainted-destination-ask` shared-card and late-contact windows; `policy-observation-pause` 600 ms against a `Date.now()` deadline; the misbehaving extract worker's hold; `journal-idle-maintenance`, `turn-coordinator` and `ws-turn-budgets` maxima | A closed socket or a loopback contact has no later frame to mark it. The pause deadline is read from `Date.now()`, which no clock in the file reaches. The worker hold is the measured input. The maxima are never awaited on success. |
| ui-react `draft-files.test.ts`, `attachment-queue.test.ts` | The draft is saved only after the 800 ms debounce; the queue asks again only after its busy retry | Fake timers advance the debounce (799 ms, then 1 ms) and the 2 s busy retry, instead of 900 ms sleeps and a real 2 s retry. |
| ui-react `composer-files.offline.tsx`, `hygiene-media.layout.tsx` and its fixture | A held send is sent once on acceptance; `a` sends nothing while checking; a busy preview is ready once the foreign preview frees the scan | The fixture socket delivers the host's acceptance, the key handler's synchronous send is read at once, and the fixture answers `releasePlans` after the foreign preview has finished, instead of 50 ms–1.2 s. The native-loader windows stay with their reason: no page event marks a request that is never made. |
| ui-sdk `refused-launch-gate.test.ts`, a refused or orphaned gated payload | The payload never starts once its gate is refused | The test polls `/proc/<pid>/stat` (PID and start time) until each gated sandbox is gone, with a 10 s failure maximum, instead of 1.2 s windows. The signal delays stay: they stand in for scheduler latency. |
| Kept real time, reason in source (other packages) | Claude `transcript-archive-event-loop` fsync delay; ui-sdk `inference-relay` and `provider-relay` native socket idle timer; ui-kit `ghost-handoff` and `streaming-handoff` long tasks | Each is the stimulus: slow IO, Bun's native idle timer, which no JS clock advances, and a long task that must also delay the browser's own frames. |

## Continuity settling boundaries

Networked continuity contexts start with native offline state, create their
page, then explicitly transition online before loading the app. Playwright's
initial online default can inherit an offline host namespace; a connected
loopback WebSocket alone does not establish the upload queue's native online
precondition. The fixture asserts both starting states, and every subsequent
drop/recovery checks native connectivity and one trusted offline/online event.
No navigator property is replaced. Namespace and local-origin guards still
restrict egress. Failed scene preparation closes its owned browser context,
including its page listeners, before rethrowing the original failure. If
cleanup also refuses, an aggregate preserves both failures.

Reconnect preparation advances the real client's registered backoffs through
1000/2000/4000 ms of logical time, checking that no connection starts before
each complete delay and awaiting each actual failed native handshake before
advancing again. One original 20-second failure cap covers the whole drop.
The clock observes the client's `onclose` callback and owns only its final
registered timer: that callback ends with `scheduleReconnect`
(`ws.onclose`, `packages/ui-sdk/src/client/ws-client.ts`;
`scheduleReconnect`, `packages/ui-sdk/src/client/ws-client.ts`).
The test independently checks the three registered delays and the native
connection-attempt/failure counts. A changed registration order or callback
must satisfy those controls; it cannot silently become a shorter policy.

Date, animation frames, Motion, media, other timers and the 500/1000 ms native
observation horizons remain on real time. A full-page clock distorted Motion's
finite-animation timeline during profiling, so it is not used here. Online
recovery cancels the remaining real reconnect timer through its original
handle. Before closing each context, the fixture reads back complete timer
and per-socket `onclose` descriptors, including their current original
handlers. Restoration checks run independently of the restoration actions.
The [source-bound measurements](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/runtime-test-costs-2793.json) record
the profiling and mutation controls for [#2793](https://github.com/schlessera/brain-kit/issues/2793).

The rendering helper (`finishRender`,
`packages/ui-react/tests/connection-continuity-runtime.test.ts`) waits
finite animation completion, fonts and two stable geometry frames. It does **not**
claim arbitrary asynchronous work is finished. The negative-window helper
(`async function settle(`, `packages/ui-react/tests/connection-continuity-runtime.test.ts`)
uses explicit per-site native horizons and the original two animation frames.
It does not add a wait for all finite animations at these negative-observation
sites. The rationale and execution ownership for all seven sites are below.
The finite-animation helper serves the four original rendering call sites,
its readiness control,
the two newer-turn preparations after their scoped resync acknowledgement,
the three held-snapshot recoveries after current draft acknowledgement, and
their drop preparations after the native offline/status/banner checkpoints, and
the twenty scoped queue releases in the ten-cycle cases.

| Call site | Causal completion before measuring | Observation retained |
| --- | --- | --- |
| Scene startup; snapshot startup | Connected host and advertised draft support; the ready Send action or streaming Stop state is observed before Enter (streaming keeps Enter available) | Rendering only; no recovery/no-send baseline exists yet. |
| Scene's first running text before New chat; snapshot's original running text before arranging its race | The expected text is rendered; next navigation/input is a real browser action | Rendering only; later race/recovery observations remain. |
| Scene after scrolling | Draft Saved plus host revision/content/attachment acknowledgement, then actual wheel movement | 500 ms = 250 ms device debounce + 250 ms native margin; captures layout after native scroll-context persistence/adoption. See the native-horizon rationale below. |
| Scene drop | Upload abort processed, disconnected transport, unreachable host and visible banner | 500 ms = 250 ms device debounce + 250 ms native margin; late focus, send and upload-state reactions remain observable. |
| Snapshot drop | Original native offline/status/visible-banner checkpoints; no held upload or immediate offline geometry oracle | Existing finite-native rendering. Current draft acknowledgement remains on recovery; final no-send and identity observations remain. This does not certify every Motion banner animation or drain future work. |
| Scene recovery | Connected host, removed banner, final scoped status and completed replay; intentionally held scene histories use their own release/status barrier | 500 ms = 250 ms device debounce + 250 ms native margin; reconnect cannot hide a later focus/send/replacement effect. |
| Snapshot recovery | Connected host and removed banner; initial native restore, acknowledged current draft, and actual current-socket resume/connect reads admitted to the held backend gate | Scoped acknowledgement plus finite rendering. Final negative windows remain; no history or storage drain is claimed. |
| Released queues in ten-cycle cases | Expected multiplicities of held native payloads reach synchronous handlers; additional identical reports are allowed; a scope assertion excludes draft acceptance, transcript adoption and history refresh | Existing finite rendering; all original pill identity/removal, layout, focus, draft, upload and no-send assertions remain. The preceding recovery and final negative windows remain. |
| Snapshot old turn end | Non-streaming UI plus fresh native idle for the exact old session and turn | Actual host-slot completion before the peer starts its successor. |
| Snapshot newer turn text | Initial reconnect reads are held; subsequent current-socket resume/history/detail completion, committed newer turn and clean current draft | Actual scoped acknowledgement plus finite-render readiness before selection; later negative window remains. |
| Snapshot released status | After explicit release, the native snapshot reports the current host turn under the delivered history-freshness policy | 500 ms = 250 ms device debounce + 250 ms native margin; delayed history/status must not end the live turn or disturb focus. |
| Recovered turn completion | Terminal text, non-streaming state and queued follow-up text | 500 ms = 250 ms device debounce + 250 ms native margin; node identity and disappearance of the consumed pill are checked after delayed native adoption/rendering. |
| Native IME start/commit | CDP's real IME operation has returned; expected composition events, text and selection are checked afterward | 1000 ms = 800 ms host-save debounce + 200 ms native margin; no forced end/blur from a delayed save reaction. Final committed draft also reaches the host. |

The held-history gap case intentionally releases its final history after the
recovery observation window. Its later node/text check proves replay continuity;
it is not the witness for delayed focus loss after final status. The ten-cycle
case observes that later effect through its retained native window.

The history and queue receiving observer is only a barrier for the current
synchronous production handlers, not a generic asynchronous-handler completion
claim: `session_history` and scoped `status` update the chat store synchronously
(`session_history`, `packages/ui-react/src/hooks/websocket-handlers/chat.ts`;
`msg.type === "status"`, `packages/ui-react/src/hooks/websocket-handlers/chat.ts`), while
queue adoption updates the follow-up/draft stores synchronously
(`function queueReport(`, `packages/ui-react/src/ws-client/follow-ups.ts`). Native protocol
completion, committed store state and the retained observation window serve
different purposes. A future asynchronous handler needs its own committed-state
acknowledgement before this barrier remains sufficient.

The queue replacement applies only to an already-accepted queue on a held running
turn, with no started/dropped entry or drawn queued user. The fixture checks that
scope before release and counts per-payload receipt minima after the synchronous
handlers. Payloads have no nonce, so this proves application opportunities, not
unique event identity. Its bounded recorder fails on overflow. In the installed
Zustand 5.0.15 and React 19.3.0 path, the store subscription uses `useSyncExternalStore`; changes
schedule synchronous React work in a microtask. The mounted pending-pill branch
has no deferred timer, IO, animation or suspense. The later page-task receipt and
existing finite-render helper therefore precede the original identity assertions.
This conclusion does not apply to arbitrary React or asynchronous handler work.

The existing immediate pending-stack assertion in `follow-up-queue.test.ts` owns
the synchronous store guarantee: deferring the production report write through
`queueMicrotask` fails it, and the restored full lower file passes. Native controls
retain the other half: the same production unstable-id fault fails the unchanged
removed-pill assertion with both old and new waits; a two-second native delivery
delay is awaited; bypassing the receipt barrier fails on missing reports before
those deliveries. An extra identical native report is accepted in every phone
cycle. The fifteen-case native comparison passes with both widths and
all ten cycles; all 1,836 original assertion executions remain across the same
85 assertion sites, with forty added scope and receipt checks. No remaining negative window is shortened.

The [source-bound queue study](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-queue.json) records
107 versus 87 negative observations. The twenty queue boundaries saved
9.703 seconds in the sequential local pair; total test-body time was lower by
11.808 seconds and whole-command time by 17.280 seconds, including build/setup
variation on an uncontrolled shared host. These are local observations, not a CI
critical-path claim. The evidence includes CPU, peak RSS and unsuccessful control
costs. Scroll and IME alternatives retain their windows because their native
input/host acknowledgement does not complete separate delayed device writes.
That historical study did not establish durations for the remaining 87 windows.
The following native-horizon study records their operational bases and margins.

### Native continuity horizons

The [source-bound native-horizon study](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-horizons.json)
attributes all 87 observations to seven boundaries. Every window is retained;
none is replaced by an intermediate receipt or by stable geometry. The two IME
sites use 1000 ms rather than 500 ms, since native composition changes the draft
and the host-save debounce is 800 ms. `observationCalls` and
`retainedFrameCalls` therefore remain **87 = 87 minus zero replacements**. The
per-site `sites` counters distinguish attribution from helper-definition counts.

**Native failure mode and operational basis.** A native wheel, selection/focus
change, upload abort/resume or host draft reconciliation can schedule a separate
device-context write. That write reads native browser state and enters browser
locks/IndexedDB before adopting retained draft records back into the mounted
stores (`function context()`, `packages/ui-react/src/lib/local-work.ts`;
`async function flush(`, `packages/ui-react/src/lib/local-work.ts`;
`adoptDeviceRecord`, `packages/ui-react/src/lib/local-work.ts`). The real
scroll listener schedules that work (`handleScroll`,
`packages/ui-react/src/components/chat/chat-page.tsx`), as do draft,
track, selection and focus subscriptions (`stores.drafts.subscribe`,
`packages/ui-react/src/lib/local-work.ts`). A protocol receipt or the
first moved wheel frame can precede this native write and its React reaction;
late adoption can blur the field, change scroll/selection, replace an answer or
restore a consumed pill. A disconnected upload can similarly be misclassified
as failed after its abort (`setOnline`,
`packages/ui-react/src/lib/track-uploads.ts`). Native offline/online
checks, actual upload state, held-history release and scoped status/replay
acknowledgements remain separate positive conditions.

**Duration and margin.** In the quiet scenes, `changed` registers the real
250 ms device debounce (`LOCAL_WRITE_DELAY_MS`,
`packages/ui-react/src/lib/local-work.ts`; `function changed()`,
`packages/ui-react/src/lib/local-work.ts`). The five non-IME boundaries
retain 500 ms: one 250 ms scheduled opportunity plus 250 ms (100%) headroom
for native dispatch, storage/lock continuations and React work, followed by
the original two native animation frames. This is a bounded opportunity to
observe forbidden effects, not an assertion that arbitrary storage IO drains
within 500 ms. The 2000 ms maximum coalescing delay governs continuous edits;
these sites make no continuous edits during the horizon and do not test that
policy. Draft debounce/backoff correctness remains in the lower draft/device
suites. Host-save completion is independently acknowledged where the scenario
requires it; host/network failure maxima and retry intervals are not sleeps to
be added to these windows.

For real IME start and commit, input also arms the **800 ms host debounce**
(`SAVE_DELAY_MS`, `packages/ui-react/src/lib/draft-client.ts`;
`function schedule(`, `packages/ui-react/src/lib/draft-client.ts`). The native horizon
is 1000 ms: that 800 ms opportunity plus 200 ms (25%) dispatch/IO/render headroom
and the original two frames. The parallel 250 ms device debounce is inside this
horizon. The final exact committed draft still has to reach the host. Returning
from CDP neither completes that save nor proves that native IME focus survives
its reaction. A 500 ms observation could pass before the production save fires.

**Why native time and which tier.** Advancing JavaScript timers alone does not
advance native wheel/IME event delivery, socket/abort dispatch, browser locks or
IndexedDB transactions into their mounted React effects. These cases protect
the interaction among those real systems, with the original focus, event,
identity, no-send and upload assertions after an actual elapsed opportunity.
They are required affected **native runtime** proof in normal unit discovery on
explicit ready-candidate confirmation and on main, under [the #1854 policy](../decisions/ci-utility.md#scheduling-and-selection).
Drafts still run cheap gates; these windows are neither moved to standalone
endurance nor made optional. Margins are chosen operational headroom, not
measured universal IO bounds or a claim that the durations are mathematically
minimal. Slow or later IO is not certified by a quiet horizon.

| Issue / boundary | Calls by caller across both widths | Watched original failure |
| --- | --- | --- |
| #2627 `sceneDrop` | stale history 2; fresh history 2; missed progress 2; ten-drop case 20; IME two-drop case 4 = **30** | Late blur, unsolicited send, failed rather than paused upload, or moved/replaced scene. |
| #2627 `sceneRecovery` | stale history 2; fresh history 2; missed progress 2; ten-drop case 20; IME two-drop case 4 = **30** | Reconnect/history adoption hides a later focus/send/replacement effect. Intentionally held history still releases later at its own barrier. |
| #2628 `sceneScroll` | stale history 2; fresh history 2; missed progress 2; ten-drop case 2; IME case 2 = **10** | Native scroll-context persistence/adoption moves the reader after the first wheel frame and host Saved. |
| #2628 `imeStart` | native IME case once at each width = **2** | Delayed draft save/adoption forces composition end or blur. |
| #2628 `imeCommit` | native IME case once at each width = **2** | A save reaction adds an end event, loses focus or moves the committed caret. |
| #2629 `recoveredTurn` | stale history 2; fresh history 2; missed progress 2; ten-drop case 2; IME case 2 = **10** | Late adoption replaces the original answer, loses the queued reply or restores its consumed pill. |
| #2629 `releasedSnapshot` | empty/newer, failed/newer and failed/quiet at 320 px = **3** | Delayed history/status or device reconciliation ends the current turn or moves focus/selection. |

The study records original and instrumented matched controls, full-file and
caller timing, native delayed-fault mutations and restoration. It makes no
local or CI saving claim: all 87 native opportunities remain, and the four IME
windows deliberately add 2000 ms of requested observation per complete run.

## Private conformance counterexamples

`packages/core/tests/seam-contracts-nonconforming.test.ts` runs the published
contract callbacks against intentionally malformed in-memory implementations.
Its six fixed-deadline fixtures and two never-settling controls use the
private clock (`withContractClock`,
`packages/core/tests/helpers/contract-clock.ts`). Every original case and exact
expected failed-case list remains. The clock delivers registered callbacks in
deadline/registration order, drains their real promise continuations between
deliveries, and advances `performance.now()` to the delivered deadline. Each
contract case restores complete timer/elapsed-clock descriptors and discards its
own pending fake callbacks, including when an assertion fails.

The cwd and streaming-agreement counterexamples also use that clock, limited
to the two `run honours timeoutMs:` callbacks by `clockedRunnerDeadlines`.
Their cwd and tool-event callbacks run in native time; the controlled callbacks
only await the in-memory hanging runner's deadline and contract ceiling, with
synchronous scratch-directory setup and cleanup. No asynchronous IO or child
process is driven by the private clock. Their exact expected failed-case lists
remain asserted.

| Malformed fixture | Actual contract boundary and expected failure |
| --- | --- |
| Embedding rejects at 40 or 300 ms regardless of signal | Fails the live-signal case requiring 1000 ms pending. The separate early/late abort case still observes actual rejected promises. |
| Embedding rejects at 1500 ms | Passes the 1000 ms live-signal observation, but misses rejection within 400 ms of the 50 ms and 700 ms aborts. |
| Embedding ignores abort forever | Passes the live-signal observation; fails the early/late rejection case at its actual 450/1100 ms horizons. |
| Runner rejects at fixed 600 or 1200 ms | Passes the short case (elapsed greater than 350 ms, settled by 1500 ms); fails the long case's elapsed lower bound of greater than 2450 ms. |
| Runner rejects at fixed 3000 ms | Misses the short case's 1500 ms horizon; passes the long case (elapsed greater than 2450 ms, settled by 3600 ms). |
| Runner ignores deadlines forever | Fails both the short 1500 ms and long 3600 ms settlement horizons. |

These fixtures prove the oracle rejects those counterexamples; they do not
measure native runtimes. Published helpers and timing bounds are unchanged.
`seam-contracts.test.ts` retains native-time provider/transport conformance, and
`agent-runner-contracts.test.ts` retains the actual built-in runners, stand-in
child CLIs, real elapsed deadlines, exit-code checks and all six cases per
runner. Conforming and buffered-streaming self-tests also retain native time.
The private clock controls have independent before/at/tied-deadline, promise
outcome, cancellation, failure-cleanup and clean-successor assertions. Clock
infrastructure errors propagate rather than counting as expected contract
failures. This scope must not spread to real child processes or IO waits.

## Releasing worker holds and account effects

Worker-state fixtures acknowledge their release gate over stdout, then block
on a parent-provided stdin line. The parent records admission refusals and held
bytes before releasing the relevant turn. The parallel-fit case releases both
workers after observing both reservations; the growth case releases its holder
after collecting the grower's result. Retry turns append and exit immediately.
The late-swap background writer acknowledges its initial regular transcript,
then waits for release before replacing it with a link; the shell joins that
writer before exiting. Copy-out still observes the final tree after the worker
namespace is gone. The mount-separation filler similarly acknowledges a full
filesystem and stays held through the other worker's assertions, with release
and collection in cleanup.

The association/sign-out fixture's `captureUnassigned` awaits a React passive
effect acknowledging the account-clear commit. Descendant account effects,
including recording-tray recovery, start before that acknowledgement. The
existing native recording-lock barrier then waits for those recoveries before
capture starts. Both callers also assert the committed effect's account key
was null at capture start. This completion barrier uses actual React and native
lock progress rather than advancing a JavaScript timer or native media clock.
The delayed-commit control suspends the account-clear render until the parent
releases it. It observes either the effect-acknowledgement request or an actual
capture start, so deleting the barrier reaches the named early-start assertion
instead of hanging at a wait for an acknowledgement that was never requested.

## Measuring a replacement

Record the source SHA and exact changed inputs, Bun/browser versions, resources
and scenario count. Serialize comparable local runs; report uncontrolled host
load. Keep test-body, whole-file, setup/build and actual awaited delay separate.
A fixed wait's requested duration is only a lower bound on elapsed waiting;
polling needs its execution count. CPU time and maximum RSS describe resource
cost, while CI queue delay, runner consumption and critical path need their own
receipts. Historical runs from another SHA are context, not controlled gains.

For each changed temporal guarantee, preserve a named mutation/restoration
receipt: early and late registration, wrong interval, lost cancellation, and
premature readiness. A timeout or module-load failure alone does not demonstrate
the intended assertion. The delivery PR holds measurements and mutation receipts;
this document holds the durable rule and source attribution, not work status.

## Reading executed observations

The [measurement sample](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-observations.json) records ten full
files at their actual source identities. It is historical evidence, not a list
of all tests or a repository-wide cost total. Each observation names its original
line and column or helper anchor, the scenario contexts captured when it began,
started and completed counts, and accumulated duration. Zero means an observed
zero; a null total means a started observation did not finish. Missing metrics
remain unmeasured. Source helper counts never stand in for execution counts.

The commands retained their existing offline guards, original waits and assertions.
The evidence records actual environment overrides and guard scope. These were
local commands, without a recorded network-namespace or container wrapper; the
Bun preload is not proof of native browser socket isolation. Hosted required
proof retains its own environment and is not replaced by these observations.
Temporary synchronous counters were removed byte-for-byte. Whole commands were
timed inside a shared benchmark lock; unrelated host load and observer overhead
were not controlled. Build time is inside the owned runtime commands but outside
the shared association command, whose build also served another file. CPU and
maximum RSS describe the timed command's process tree; maximum RSS is not the
sum of simultaneous process memory. These samples are attribution, not savings.

Several distinctions matter when interpreting the data:

- Association samples distinguish actual condition completion from native media
  capture and late-writer/deletion windows. Parallel-session samples distinguish
  physical pointer holds and host-stop transport drains from renderer settling,
  readiness and no-send/security observations. These measurements do not justify
  removing the later forbidden-effect assertions.

- Renderer phase-budget outcomes overlap fixture delays and each other. Their
  accumulated completion time can exceed test-body wall time. None of the
  45 failure watchdogs fired, so their configured maxima are not elapsed costs.
- The Unix-manager fixture started a 100 ms response delay, but the client
  reached its 20 ms deadline and the process exited before that delay completed.
  The fixture's total duration is unknown; it is neither zero nor 100 ms of
  measured awaited cost. Its real Unix transport and uncertainty assertion remain.
- PDF fixture timer delivery is registration-to-callback latency, separate from
  explicit awaited sleeps. Its 60000 ms error-control deadline does not mean a
  minute of successful execution. Silent-worker deadlines, late error delivery
  and retired-worker cleanup are different observations.
- Native condition completion includes IO and event processing. Its internal
  polling count is unknown unless that polling loop itself was instrumented.
  The in-memory recording-transcription tests do not prove native media encoding.

The unit samples also explain relative horizons without inventing native
exceptions. A keyed-lock 40 ms observation crosses its configured 30 ms cancelled
waiter deadline. Fake renderer delays separate overlapping acquisition/render
budgets; late-cleanup sleeps give continuations an opportunity to run. A PDF
retirement window observes disposal while a retry is still held. These
in-process doubles do not establish a need for real browser or process time;
clock or completion replacements must still preserve their negative assertions.

Native browser denial and continuity windows retain their existing bounded
observation policy. Actual navigation/download cancellation acknowledgements or
complete delayed-effect boundaries would be needed to replace them. A stable
DOM frame alone does not establish either. Scope's independent writer/observer
opportunities have a different, explicit native rationale in its proof document.
Execution ownership follows [required proof](testing.md#required-proof-for-a-pr);
an expensive negative window is not automatically an endurance scenario.


## Default-test observations with native network isolation

The [additional default-test sample](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-default-observations.json)
records frozen source `04a659593379a0c8da9c049fa649124d6fd54f70`: 70 complete
files and five selected enrichment cases, plus a separate imported-await
observation of the already measured scrape client. These are 72 runs across
71 files. The first set passed 1009 cases and 5337 expectations; the imported
observation repeats 28 cases and 70 expectations. They are neither unique
repository-wide assertion counts nor a savings comparison. Each run retains
its file hashes, command, actual wait sites, case identities and resource data.

These commands used the existing preload and doubles inside an explicit user
and network namespace. The wrapper enabled only loopback, verified that no
routes existed, and timed the test after namespace setup and lock acquisition.
Early samples mapped namespace uid 0 to the ordinary host user. Later samples
retained uid 1000 and dropped setup capabilities before running Bun; each record
names its actual profile. No browser launched. Render samples use happy-dom and retain real React effect
processing with scripted transports; they make no Chromium paint or geometry
claim. Real SQLite/filesystem work,
scripted provider streams, local HTTP where used, native FIFO IO, and the
writer-gate dead-process fixture retain their respective boundaries. This environment does not amend the
earlier direct observations' isolation limitations or replace hosted proof.

`reportedBodyMs` sums only case timings emitted by Bun. A case with no emitted
timing has `bodyMs: null`; it is not assigned zero. Observation counts include
zero-execution source sites. Case indexes map the executed callback ordinal to
the runner's full case name; parameterized source-name patterns are retained.
Helper spans may overlap their leaf waits. For example, enrichment has six
measured helper spans containing 60 native event-loop turns, not 66 independent
turns. Concurrent fixture requests can likewise accumulate more elapsed time
than their shared test body.

The samples establish several useful distinctions:

- A scrape client's injected pacing clock did not control its imported HTTP
  retry sleep. The separate imported observation measured four native retry
  waits totaling 1462.284 ms and six controlled pacing completions totaling
  0.062 ms, with no observed default native pacing wait. Retry jitter was not
  pinned between attribution samples; their 2.31 and 1.58 second file durations
  do not measure a speedup. [The retry-clock scope](https://github.com/schlessera/brain-kit/issues/1918)
  preserves that distinction.
- Authentication and pricing race observations completed promptly despite
  100–500 ms watchdog branches. Those watchdogs did not win the measured races;
  callback execution later in the file was not counted. Session recovery did
  await its actual 3000 ms production deadline: 3001.349 ms observed, rather
  than the losing test watchdog's 6000 ms. [The recovery-clock scope](https://github.com/schlessera/brain-kit/issues/1922)
  retains concurrent probe ownership and unfinished-read reuse.
- A native FIFO test completed its readable-pipe race in 8.292 ms while 272
  other pipes remained idle. The 5000 ms watchdog did not win. Pi autonomous
  yield instead races work against cancellation without a timeout branch; its
  three completed races are operation spans, not watchdog budgets.
- The track-draft 5 ms delay separates wall-clock timestamps before reopening
  and adding to a queue. It does not observe a forbidden asynchronous action.
  Store helpers using `setTimeout(..., 0)` are native timer turns, even where an
  older source comment calls them microtask hops.
- A journal-copy test uses a native 1 ms interval as an event-loop responsiveness
  witness while copying 8 MiB. It observed 42 callbacks before the first copy
  completed and 80 before clearing the interval; three file-operation spans
  totaled 154.447 ms. It never sleeps for a chosen capture duration. Delivering
  fake callbacks after a blocking copy would not prove that other sessions
  could run during the IO. The requirement is at least one real callback before
  completion, not a universal minimum elapsed copy time.

Some relative horizons have a concrete source basis without establishing a
need for wall-clock time. The writer-gate's four 60 ms windows observe locking
and cancellation over its configured 10 ms polling interval; the revert-gate's
10 ms observation covers configured 1 ms polling. Inbox unsubscribe retains a
150 ms no-scan observation after cancelling a 100 ms foreign-write poller.
These native opportunities and existing margins identify what a replacement
must preserve. They do not prove that the margins are minimal or that controlled
registration/callback delivery would be insufficient.

The data leaves those replacement and minimum-window questions explicit. Test
file counters alone do not enumerate imported timers or embedded child work;
a source line with zero observed execution is not a proof of zero repository
cost. For example, the Claude held-result test reports about 3000 ms of body
time matching its imported acknowledgement grace, while the separately
observed 500 ms watchdog race completed promptly. Its imported timer
registrations and callbacks remain outside this sample. One nested authentication wait remains uninstrumented to preserve the
original enclosing await expression. Browser media, native fixture lifetimes,
independent process observations and experiment readers require their own
attribution. Higher measurement cost is not itself a reason to exempt them from
the rule or move them out of required proof.

## Ghost handoff boundaries

The nine former 640 ms settlements in `packages/ui-kit/tests/ghost-text.test.tsx`
retain their assertions. The test captures every global timeout registered by
these mounted components, including a wrongly configured delay. Its independent
600 ms oracle checks the actual `useArrival` effect (`useArrival`,
`packages/ui-kit/src/internal/GhostText.tsx`). happy-dom computes no CSS
animations, so no fade runs and the hook ends the handoff on its 600 ms
fallback timer. Stand-in fades cover the path where a fade runs (#3425). At 599 ms the same outgoing
and incoming nodes must remain; at 600 ms the real callback runs inside React
`act`, whose committed result must remove both handoff classes. Neither an
arbitrary microtask nor immediate absence proves completion.

| Original settlement case | Retained guarantee after the committed deadline |
| --- | --- |
| Placeholder: flips the opacities | Ghosts and handoff classes leave; arrived text remains. The DOM test observes classes, not computed opacity. |
| Placeholder: ending the handoff does not remount content | Clicked counter state and mount count survive; button identity also survives. |
| Refetch starts mid-handoff | The newest ready value sizes the next loading ghost. |
| Foot dot reserved only when one is coming | The ready dot and subsequent loading reservation still follow the supplied metadata. |
| QueueItemRow arrival | The row loses its ghost layers and refetch preserves the previous value's length. |
| SearchResultCard arrival | The card loses its ghost layers and refetch preserves the previous value's length. |
| FileRow arrival | The row loses its ghost layers and refetch preserves the previous value's length. |
| ActionCard arrival | The card loses its ghost layers and refetch preserves the previous value's length. |
| StreamingAnswer first token | Text remains above the outgoing ghost, minimum height holds and the ghost leaves. |

Additional controls cross a cancelled old deadline during the next arrival,
then its fresh 599/600 ms boundary; exercise actual StrictMode effect
setup/cleanup/setup with a live arrival; cross deadlines after unmount; and
induce a failed assertion before mounting a clean successor. Every root is
owned before rendering and unmounted in teardown. Full global property
descriptors are restored even on failure, and cancelled callbacks cannot run
in the successor. The original glyph, role, style, accessibility, inertness,
interaction, ordering and loaded-state assertions stay in this file.

Native proof remains unchanged and required: `playHandoff` in
`packages/ui-kit/stories/_ghost.tsx` observes mid-handoff opacity,
320/720 px geometry, a 600 ms fade in animation time, a fade that ends before
removal (#3425) and removal within three rendered frames of that fade's end
(#3417). LoadingToReady
stories run in both Storybook theme projects. Chromium's
`packages/ui-kit/tests/visual/ghost-handoff.visual.tsx` retains both themes,
input-orchestration and main-thread-stall exclusion, a long task right after
the commit that delays the fades' start (#3425), and the mutation holding one
width's ghost 400 ms past its fade that still fails.
Logical component time proves none of CSS rasterization, native elapsed
animation budgets or geometry. Production JavaScript and CSS remain 600 ms.

On an intermediate-opacity assertion failure, the story emits a bounded native
animation receipt for both widths, including the original sampled values,
selected layers, commit times and current animation state. Extra computed-style
and animation reads occur only after failure; capturing them before the oracle
could start a pending animation. Capture errors preserve the original assertion.
The receipt diagnoses recurrence; it does not establish a cause for #1946.

## Native fixtures, renderer effects and experiment transports

The [native observation sample](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-native-observations.json)
retains a separate frozen `04a659593379a0c8da9c049fa649124d6fd54f70` identity.
It records 103 command observations across 101 files, plus four unmodified
selected location controls. Ninety-nine observed commands passed and four failed;
the failed outcomes and repeated subsets remain explicit. Its render cases use happy-dom and real React effect processing; its native
cases exercise their existing child processes, filesystem, sockets and worker
boundaries. None launched Chromium. Experiment commands select three files,
after a separate build and copy installation of the same lock; they are not a
complete experiment-tier or release receipt. The data records exact commands,
file hashes, original observed expressions, case outcomes and resource use.

Each command ran inside the shared benchmark lock and an explicit user/network
namespace. The wrapper retained the ordinary user identity, enabled loopback
and dropped setup capabilities before timing Bun. One selected inbox control
also provided a namespace-local dummy interface at a reserved benchmark address:
no external link, gateway or default route was present, and all capability sets
were recorded as zero. This lets its original non-loopback bind/refusal oracle
run without giving the child external connectivity. The earlier loopback-only
run failed four fixture prerequisites; that is a harness mismatch, preserved
separately from the four-case passing control.

Four unsuccessful full-file commands remain in the sample. The other three
encountered the checkout-location-sensitive fixture oracles tracked in
[#1931](https://github.com/schlessera/brain-kit/issues/1931). Separate selected
controls use identical source in a non-temporary checkout. The host-boundary
case had already proved absence of the host sentinel; its failing text oracle
confused a same-spelled file in worker-private temporary storage with refusal
of a host path. Passing changed-environment controls neither repair temporary
checkout support nor turn an earlier full-file failure green. Passing siblings,
failed cases, repeated controls and unexecuted paths remain distinguishable.

The observations separate several temporal contracts:

- The boot-probe suite preserves thirteen original subprocess scenarios and two
  native five-second forward/backward wall-clock-jump controls from #2180. The unwrapped
  target and both hung-helper cases retain native 4950–6500 ms elapsed proof.
  Ten other cases capture the actual source-owned 5000 ms primary callback;
  after real version output, subsequent pending stdout/stderr reads and native
  target readiness, 4999 ms cannot deliver it and 5000 ms delivers it once.
  Their elapsed operand explicitly combines logical primary time and native
  settlement, retaining the 1500 ms settlement allowance. Cleanup (250 ms),
  helper cleanup (200 ms), signals, pipes and subprocess exits remain native.
  Elapsed observations and bounded readiness/cleanup polls use monotonic time;
  only the two native jump controls patch Date.now, with full restoration.
  Inherited-pipe readiness compares the live descendant's actual endpoints
  with the exited parent's endpoints. Successful exit/EOF proves cancellation;
  assertion and actual disappearance-failure witnesses prove pending-work
  settlement and complete descriptor restoration. Eight-second fixture holds
  end in owned cleanup. Historical 66.73-second measurements describe the
  original native file; delivery measurements and fault receipts belong to
  [#1939](https://github.com/schlessera/brain-kit/issues/1939). They do not
  resolve the independent historical helper-PID investigation in #1310.
- Seven stale-write watchdogs requested 20000 ms; none fired, and all seven were
  cleared after roughly 329–357 ms. A supplemental HTTP observation recorded
  four 3000 ms watchdogs, also cleared without firing. These registration-to-clear
  ages are lifecycle measurements, not awaited sleeps. The server-import
  watchdog likewise cleared without firing. A losing race alone would not have
  established whether its callback ran later; these records actually observe
  the local native timer handles.
- Native worker publication retained its 1 ms interval during the 16 MiB copy.
  It observed 65 callbacks before clearing the original handle after 72.851 ms.
  The oracle concerns actual destination publication during IO, not elapsed
  waiting for a chosen duration. This copied-manager fixture does not qualify a
  real Btrfs installation. Imported timers and embedded worker holds outside
  the observer remain unmeasured.
- Geo fixtures retain native pacing, cross-process lock behavior and deliberate
  provider latency. The stalled-operation races completed after approximately
  507 ms and 5023 ms; those are observed winners, unlike the unrelated losing
  watchdogs. The explicit 1 ms byte spacing, 10 ms post-write observation and
  150 ms late-EOF schedule in experiment children are fixture scheduling, not
  successful waiting for their larger kill deadlines. Child callback counts
  remain unmeasured where adding telemetry would change the transport oracle.
- Isolated renderer files preserve both the outer harness and embedded child
  suite. The outer case already contains child execution; child case counts,
  operation spans and reported body timings are separate. React `act`, helper
  completion and their inner timer turns can overlap. Neither two effect turns
  nor a stable DOM state establishes that a later forbidden effect is drained.

`reportedCaseBodyMs` sums only timings emitted for the recorded cases, including
failed cases when Bun reports their timing. Missing timings remain null. The
observations include zero-execution sites; they are not zero-cost claims about
imported or child work. Native timer callback ages and clear ages are distinct
from accumulated awaited durations. Source restoration and unchanged original
await/expectation expressions protect the existing test oracles, but temporary
observer overhead and shared-host load were not controlled. These are attribution
receipts, not before/after speedups or a replacement for required hosted proof.

Minimum-window review still follows the rule above: name the forbidden effect,
its real opportunities to occur, and a minimum justified observation window with
its operational basis and chosen margin. The source can establish a relative
ordering or an existing tolerance without establishing the smallest reliable
native duration. Native cancellation, publication and stdout ownership must
remain proven even when a registered host timer can advance logically. Missing
callback counts or imported-operation spans require their own scoped evidence;
expense alone is not an exception or a reason to move proof to endurance.


## Browser, callback and source-bound horizon observations

The [browser observations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-browser-observations.json) retain
70 selected project/file commands at frozen source
`04a659593379a0c8da9c049fa649124d6fd54f70`, plus four explicitly overlapping
leaf-observer supplements. The initial commands passed 5,599 case executions;
this is not a distinct-source test count or complete browser qualification.
Their 27 unexecuted cases are individually named: ten original fine-pointer
keyboard skips, sixteen deliberately excluded existing failures, and one reused
native endurance case. The supplements passed 102 case executions. All three
pointer projects remain represented. The pinned offline image, actual selection,
source hashes, per-case outcomes/body times, per-site observations and resources
are recorded separately. Scenario-indexed observation arrays use the columns
and label table supplied in each record.

The [completion observations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-completion-observations.json)
cover ten callback supplements, seven native host callers, five direct native
browser files, one selected artifact-frame case, the tracker counter repeat,
one selected delegated-cgroup case and one unchanged containment control.
Original child streams, exit assertions, native handles and test awaits were
retained. These are overlapping attribution records, not a new complete test
suite or a before/after speedup. Native-browser commands preserve their recorded
required-browser flags and explicit offline namespace; setup/build hooks are
separate spans inside the whole command where applicable.

Observation points matter. Bun's ordinary process-exit hook did not produce the
first ten callback sidecars, despite passing tests. Those missing counts remain
missing. The corrected `afterAll` records describe only that snapshot: later
teardown or callbacks can still occur. Ordinary child exit hooks can likewise
precede later exit listeners. A zero count means zero by the captured point;
an actual original timer clear/fire is stronger lifecycle evidence. Multiple
source candidates sharing a forwarded timer delay remain a candidate group,
not one execution attributed to each source site. Registration ages, callback
ages, operation completion and accumulated awaited time are different quantities.

Two diagnostic limitations remain visible. The first tracker command passed
12 cases and 128 expectations, but a post-run parser overwrote its direct
sidecar. Its empty arrays are invalid telemetry, not zeros. The separate unchanged
repeat passed the same assertions and records its own 78.47-second command (78.39 seconds reported by Bun),
setup and counters. The observed containment command passed three cases and
failed the Pi upstream-connection assertion; a separate unchanged selected
control passed one case and 69 expectations, with three cases filtered. The
six earlier listener counters do not cover the separate upstream, and the later
route/header assertions were not reached in the failure. Neither the control
nor a possible cross-namespace port collision establishes the cause;
[#1945](https://github.com/schlessera/brain-kit/issues/1945) retains that diagnosis.

The delegated-cgroup record is also selected proof: one case, 30 expectations,
and 22 filtered siblings. The original availability gate passed. The scoped
child recorded ordinary identity, loopback only, no routes and zero capabilities;
there is no claim of injected Bun preload through `systemd-run`. Its original
100 ms sampler fired twenty times and was cleared after 2,086.60 ms. The nested
shell's two-second lifetime and the CPU workload are separate, uncounted paths.
No cgroup capability or worker authority was broadened for the observation.

The [operational basis](evidence/test-wait-operational-basis.json) reconciles all
597 historical and 134 supplemental source rows, across 287 files. The original
inventory remains immutable. These 731 rows are source lines, not executions;
131 causal groups describe 309 rows sharing reviewed assertion paths. The other
rows retain their individual timer, sampler, frame, watchdog or fixture roles.
The records use epistemic classifications, source identities and missing
equivalence evidence. A measured site is not automatically a justified native
exception. A passing parent command does not count its embedded child's waits.
Retired source, source-candidate ambiguity, failed commands and unobserved
nested paths remain distinct from observed zero calls.

Several boundaries explain why elapsed cost alone cannot select an optimization:

- The retained HTML 1,500 ms windows follow acknowledged native actions and the
  established #1108/#1119 proof scope. Expected escapes await their actual hits
  independently. These are retained operational windows, not a measured physical
  minimum. The raw-route marker check uses its own native load boundary.
- At that inventory snapshot, continuity's 500 ms windows guard delayed focus,
  save, queue, history and IME effects after their named acknowledgements.
  Current per-site horizons and margins are in [Native continuity horizons](#native-continuity-horizons).
  Two native frames or a completed animation do not establish that all later
  forbidden work is drained.
- Cold capture's 1,300 ms interval permits real audio capture and committed bytes;
  its 350 ms entrance preparation has a different role. The 150 ms held-write
  and no-premature-mount windows remain negative observations. A JavaScript
  clock cannot produce native media samples.
- The renderer phase-budget fixture uses browser doubles. Its production
  2,000 ms cleanup timer, delayed fixture phases and 45 cleared outcome watchdogs
  have separate owners. The 3,012.94 ms summed bodies, 642.85 ms fixture awaits
  and 3,269.64 ms overlapping outcomes cannot be added together.
- Native frame workloads, pipe backpressure, process freeze, filesystem
  publication and child termination need their actual opportunities. Embedded
  shell loops, killed fixture holds and imported helpers without telemetry retain
  explicit missing counts; their source literals are not elapsed totals.

A minimum justified observation window still needs its operational basis and
chosen margin. Source arithmetic can explain an existing allowance without
proving the smallest reliable scheduler bound. Where that evidence is absent,
the records say so; they do not declare the exception complete or move it out
of required proof. Controlled-time children and native harness diagnostics keep
their own source and mutation receipts. The execution-policy work in
[#1854](https://github.com/schlessera/brain-kit/issues/1854) does not make unrelated
measurement or equivalence gaps disappear.

## Selected child and imported-helper observations

The [child observations](evidence/test-wait-child-observations.json) add ten
selected commands at the same frozen `04a6595` source: fourteen passing case
executions, 72 expectations and 75.79 seconds of command wall time. They overlap
the earlier whole-file records. The commands retain the original test wrapper,
preload and assertions inside an explicit ordinary-UID network namespace with
loopback only, no routes and dropped capabilities. This is attribution, not an
optimization comparison or complete qualification of the selected files.

The observations distinguish the work actually awaited:

- Two fragmented native-result cases each completed 532 one-millisecond byte
  waits and one ten-millisecond pre-exit wait. Their actual SDK transport,
  stdout bytes, native exit and receipt assertions remain intact. In-memory
  observations add one diagnostic file write at ordinary child exit, within
  existing filesystem authority and without per-byte IO. Rejecting or killed
  callers are not covered by those two snapshots.
- Two real geo admission children completed their original 1,300 ms delays in
  2,603.18 ms accumulated time. Their separate clock origins cannot be compared
  as absolute timestamps. The parent still proves shared admission and native
  connection ordering.
- Six host-process helper calls completed 33 ten-millisecond polls, totaling
  551.92 ms. The 687.32 ms helper spans also contain `/proc` scans; both are
  included in the 14.42-second selected command total. Neither measures timers
  inside the discovered children.
- Five other selected cases observe a 30 ms fixture delay, two native zero-delay
  turns, a 350 ms late-response fixture and an actual 1,000 ms watchdog cleared
  after 0.40 ms without firing. The native browser case includes 49.88 seconds of
  mandatory setup/build within its 51.54-second command, rather than attributing
  that time to its 0.10 ms timer callback.

The same artifact recovers eight original dispatch-frame callback events from
two saved, two-device traces. These are earlier observations, excluded from the
ten-command totals. Their capture points establish callback counts, not callback
duration or later teardown completion. Original source, log and artifact hashes
retain the association; file timestamps alone are not execution attestation.

The [child source basis](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-child-basis.json) gives causal roles
for all 75 embedded-program rows and sixteen additional reviews covering 29
imported, helper, race and control-input rows. The original 731-row artifact is
unchanged. A fixture that keeps a process alive for cancellation has no required
completed sleep duration. A watchdog is a failure ceiling; a denied shell string
and a logical scheduler declaration are not native waits. Conversely, a ready
file can precede timer registration or entry into an indefinite hold, and a
reached polling loop can execute zero iterations. Those source distinctions do
not manufacture missing runtime counts.

Exact nested counters remain absent where the existing receipt does not expose
them. Collecting those counters must preserve child authority, protocol streams,
native handles and every original assertion. Numeric minimum and equivalence
questions remain separate: a native negative window still needs the forbidden
effect, actual opportunities, minimum justified duration and chosen margin. The
source review does not complete those requirements or authorize moving proof
to another tier.

## Positive HTML navigation completion

The [native navigation experiment](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-html-navigation-boundaries.json)
separates three positive navigation halves from the seven denied-action windows.
Each fixture makes one synchronous location assignment; the attacker destination
is static HTML with no scripts or subresources. After the original actual-hit
gate, the test observes that exact document's native `location.href` and
`document.readyState === "complete"`. For the iframe, an actual changed app URL
instead returns the escape result to the original assertions. Detachment alone
never establishes completion. This boundary is specific to the fixture and does
not claim to drain arbitrary browser or application work.

Two native controls establish different parts of that guarantee. Holding the
response body for two seconds after its headers and hit makes each of the three
destinations visibly `loading`; the candidate returns only after body release
and native completion. Omitting completion fails an additional diagnostic check
with expected `complete`, received `loading`. Separately, enabling top navigation
in both actual sandbox guards and changing the self-navigation fixture's target
makes the original app-URL and exact-hit-list assertions fail. The helper does
not replace those escape failures with a detached-frame timeout. All mutation
sources were restored; the final runtime source omits experiment-only logging.

At source `085d8cc`, both full-file runs pass the same 12 cases and 134
expectations. Whole command time is 73.36 to 67.59 seconds; summed case bodies
are 22.313 to 17.566 seconds, while mandatory setup/build is 50.517 to 49.514
seconds. The ten original windows total 15,013.88 ms; the seven retained windows
total 10,507.44 ms. The three new native completion observations take 0.828,
0.748 and 0.754 ms in the ordinary passing run. Top-navigation's denied iframe
half retains 1,500 ms, as do both contexts for popup, form and download in that
historical source pair. The subsequent popup experiment below separates its
specific native denial boundary.

CPU user plus system time is 97.95 to 95.52 seconds and maximum RSS is 1,252,716
to 1,240,324 KiB. These are single paired observations on a shared host, with
the same runtime, namespace and required builds. Setup and native scheduling
also vary, so the entire command difference is not attributed to removed waits.
The five commands cost 303.35 seconds including builds and deliberate mutants.
No whole-CI speedup, global drain or universal minimum for the retained negative
windows follows from this experiment. Their operational justification remains
separate from the demonstrated positive-navigation completion boundary.

## Native popup denial completion

The [popup experiment](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-html-popup-boundaries.json) covers only
the fixture's single `window.open` call in each context. The original pointer
and click acknowledgements remain. Completion requires both the call returning
null and the exact destination's native sandbox-denial message on the initiating
page. Null alone is insufficient: successful noopener creation can also return
null. In the observed Chrome 140 implementation, this denial occurs before
auxiliary-context creation. An actual extra native page **or** attacker arrival
instead returns to the original escape assertions, including a popup whose
navigation never reaches the attacker. No quiet-DOM or shorter-window fallback
qualifies ambiguous denial.

Delaying the original call by two seconds after the click mark establishes that
both completion and denial are initially absent in each context. The candidate
waits for the actual call and native denial; omitting that wait fails the added
completion diagnostic with all three expected flags still false. Separately,
allowing popups in both actual iframe and CSP sandbox guards makes the original
empty attacker-hit assertion fail with both popup destinations. These controls
retain the original call arguments, click marker and every original matcher.
All mutated guards and fixtures were restored. Diagnostic timestamps, setup
logging and delayed actions are absent from the final runtime source.

At source `df0864655`, both full-file runs pass 12 cases and 134 expectations.
Seven native windows totaling 10,514.04 ms become five totaling 7,513.24 ms.
The ordinary popup completion spans are 0.919 and 0.813 ms; these observe
already-delivered native events, not their total latency from the click. The
popup case falls from 3,736.92 to 745.61 ms. Command wall time is 67.48 to 64.94
seconds, while Bun reports 67.38 to 64.84 seconds. Summed case bodies are 17.719
to 14.733 seconds and mandatory setup/build is 49.212 to 49.688 seconds.

CPU user plus system time increases from 94.95 to 96.06 seconds, and maximum
RSS increases from 1,238,672 to 1,249,976 KiB. The five commands cost 289.15
seconds including mandatory builds and deliberate failures. These are single
observations with the same runtime, dependencies and offline namespace on a
shared host; setup and scheduling vary. They establish neither a whole-CI gain
nor a universal minimum for the five windows retained at that recorded source.
Form, download and denied frame-to-top actions have separate proof obligations;
the following experiment addresses only the single form submission.

## Native form denial completion

The [form experiment](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-html-form-boundaries.json) keeps the
original native submit call, GET method and fields. Its return marker and the
exact destination's sandbox-denial message establish that Chrome rejected this
submission before scheduling it. Both contexts submit the same URL, so each
has its own initiating-page observer and fresh attacker-hit cursor. A new
matching hit returns to the original hit-list and tab-URL assertions; losing
the old evaluation context is never completion by itself.

Delaying the original submission by two seconds leaves its return marker and
denial absent before the candidate wait and present afterward in both contexts.
Omitting that wait fails the explicit completion diagnostic with both flags
false. Enabling forms in both actual iframe and CSP sandbox guards and removing
the actual `form-action 'none'` restriction makes the original empty hit-list
assertion fail with two form arrivals. Navigation has already removed the old
markers in that control, demonstrating why the escape path uses actual new
arrivals. All guards and fixtures were restored; final source omits diagnostic
logging, timestamps and delayed actions.

At the frozen popup candidate `c13d59b36`, both full runs pass 12 cases and 134
expectations. Five windows total 7,505.23 ms; the three retained windows total
4,503.49 ms. Native form completion observations take 0.630 and 0.642 ms after
the acknowledged click, while the form case falls from 3,731.37 to 698.39 ms.
These short observations do not measure the full native latency from the click.
Command wall time is 64.87 to 61.25 seconds (Bun: 64.78 to 61.16); summed bodies
are 14.698 to 11.659 seconds and mandatory setup/build is 49.654 to 49.083
seconds. Setup variation is separate from removed waiting.

CPU user plus system time is 95.44 to 94.37 seconds; maximum RSS increases from
1,231,784 to 1,250,848 KiB. The five commands cost 283.30 seconds. This single
pair uses the same runtime, dependencies, offline namespace and shared host.
It demonstrates neither a whole-CI gain nor a minimum for the three windows
retained at that source. The following experiment separately addresses only
the denied frame-to-top assignment; download proof remains independent.

## Native frame-to-top denial completion

The [frame-to-top experiment](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-html-top-boundary.json) leaves
the original uncaught location setter unchanged. A passive observer on the app
Page requires its native `SecurityError`, exact attacker destination and
permission-denial text. In the observed Chrome implementation, that exception
returns before the navigation request is issued. An actual changed app URL
instead returns the original escape result. An attacker hit, detached frame or
unrelated error alone cannot complete this boundary. The tab's allowed top
navigation still uses the existing actual-hit and native document-completion
gates.

Delaying the same setter by two seconds proves the native error is initially
absent and then delivered. Omitting the candidate wait fails the added denial
assertion with expected true, received false. Enabling top navigation in both
actual iframe and CSP sandbox guards makes the original app-URL assertion fail
after the app commits the attacker destination. It does not become a missing
error timeout or a later missing-link failure. The fixture gains no exception
handler or new return marker. All source mutations were restored; final source
omits diagnostic logging and the delay control.

At frozen combined popup/form source `60da0afe2`, both full runs pass 12 cases
and 134 expectations. Three windows total 4,503.99 ms; the two retained
download windows total 3,002.79 ms. The top case falls from 2,236.57 to 768.04
ms. Its ordinary error observation takes 0.037 ms because the event is already
delivered; this is not click-to-error latency. Command wall time is 62.07 to
60.44 seconds (Bun: 61.97 to 60.35), summed bodies are 11.685 to 10.428 seconds,
and mandatory setup/build is 49.843 to 49.463 seconds. CPU user plus system
time is 95.99 to 95.29 seconds; maximum RSS increases from 1,243,320 to
1,246,396 KiB. The five commands cost 279.87 seconds.

These are single observations with matched runtime, dependencies and offline
namespace on a shared host. Setup variation is separate from the removed wait.
The artifact binds the observed error transport to installed Playwright 1.63.0
source and Chrome 140.0.7339.127. It does not establish a global browser drain,
whole-CI speedup or minimum justified duration for the two download windows.

## Native child completion and deadline snapshots

The [native child supplement](evidence/test-wait-native-child-observations.json)
records fourteen further selected commands at frozen `04a6595`: nineteen passing
case executions, 191 expectations and 9.72 seconds of command wall time. These
observations cover nineteen source rows and overlap earlier full-file receipts.
The historical inventories and source reviews remain unchanged. Original native
streams, database operations, process exits and assertions remain intact inside
the explicit offline namespace. Ordinary child sidecars use existing filesystem
authority; their synchronous IO is included in command time but outside recorded
wait spans. No worker permissions or inherited descriptors were added.

The snapshot boundary matters as much as the count:

- Native late output fires one 150 ms timer; a slow pipe consumer fires fifteen
  2 ms resume callbacks. Two CI-runner 1,500 ms watchdogs and one 60-second
  keepalive interval clear without firing. Those lifetimes are not completed
  waits. The closed-input oracle completes one synchronous 1 ms poll.
- Six ledger reads each create and clear the original 5,000 ms watchdog, with
  one completed read and one chunk per call. Four are parent observations and
  two are separate child observations. Their overlapping ages cannot be added
  as elapsed test cost; other ledger callers are unmeasured by this selection.
- Four eager race deadlines have registered but remain pending at `afterAll`.
  That establishes no completion by the snapshot, not zero cost or what happens
  during later teardown. The original races and their expected results remain.
- The in-flight MCP gate completes seventeen 10 ms polls in 172.40 ms. The
  broken-output child completes its 50 ms wait before the original native exit
  code 7. Two unwind children complete their 50 ms waits in 100.20 ms combined;
  the diagnostic writes precede their unchanged readiness JSON publication.
  Their parents still assert native SIGKILL recovery and exact protocol output.
- Nine inbox and schedule children complete nineteen condition polls and one
  300 ms SQLite lock hold. Polling totals 157.06 ms and the hold takes 300.27 ms.
  Counts describe the selected interleavings, not a minimum required iteration
  count. The selected claim, restart and admission cases do not qualify the
  earlier failed listener-interface cases or unselected crash modes.

A separate pinned-browser observation logs the original canvas-load result:
22 completed CPU-work frames and 396 ms of main-thread work in one selected
979.40 ms case, within a 5.23-second command. The actual pointer, native encoder,
no-idle provider flag and every matcher remain unchanged under Docker's disabled
network. This is the helper's returned work count, not independent telemetry of
all animation-frame registrations or callbacks. Its time overlaps the body and
command; it is excluded from the fourteen-command child total.

Two rejected diagnostic arrangements remain separately recorded: a 0.16-second
observer recursion failure, caused by declaration hoisting in Bun's CommonJS
child mode, and a 0.15-second passing pricing probe rejected by the strict raw
matcher-identity check. The corrected observers preserve native callbacks and
original matcher expressions. Neither rejected arrangement is a product failure
or a behavior mutation; neither contributes accepted timer counts.

The same artifact contains a separate raw-HTML load-boundary experiment. Its
baseline observes the original 500 ms wait completing in 500.94 ms. With that
wait removed and the existing native `load` boundary explicit, allowing inline
script in the actual served CSP makes the unchanged marker assertion fail:
`Script ran in the tab` replaces the expected `Script did not run`. Restoring
the CSP makes the candidate pass. All source was then restored byte-identical.
The three commands cost 157.12 seconds, including each mandatory fixture build;
the 1,340.94 ms baseline and 571.14 ms passing candidate bodies are single
samples, so their difference is not wholly attributable to removing 500 ms.

The raw-route test now uses that explicit native load boundary and omits its
500 ms wait and bookkeeping. The marker changes synchronously before the first
await in its fixture script, so this boundary retains the original opportunity
to detect broken CSP. The immutable experiment remains tied to its historical
source; current-head qualification is recorded separately with the change.
This establishes no equivalence for the separate 1,500 ms acknowledged native
escape windows or continuity's delayed effects.
The remaining native observation windows still need their forbidden effect,
actual opportunities, minimum justified duration and chosen margin. Condition
samplers, unexpired deadlines and killed fixture lifetimes have different roles;
missing counters do not turn them into mandatory completed waits or excuse
unrelated evidence gaps.


## Query deadline and late-database completion

The [search deadline evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-search-deadlines.json) records
eight commands at source `bb4578a7`. The private search tests drive production's
actual timeout registrations at 19/20 ms and, in a separate added control,
2999/3000 ms. Real SQLite, provider promises, FTS fallback, hybrid fusion and
all original assertions remain. Successful embedding crosses its cancelled
deadline; removing the actual cancellation fails the original abort assertion.
Both one-millisecond registration faults fail the configured and default checks.
The production default remains 3000 ms.

The original late-completion test passed a structural fault that moved the race
around the whole vector search. Its closed-database exception was insufficient
as an oracle. The candidate forwards the real database's `prepare` method after
closing it and explicitly counts attempts. The same fault now fails with two
attempts: the original KNN query and its existing fallback. After releasing the
provider, one native event-loop turn covers the inspected promise continuation,
which has no intervening timer or I/O before its first synchronous prepare. This
is a source-specific completion boundary, not a global asynchronous drain.
Timer and database property descriptors restore even on assertion failure.

The full file changes from 34 tests / 145 expectations to 35 / 158. The matched
command takes 0.50 → 0.43 seconds; summed bodies take 256.58 → 184.23 ms. The
three original case bodies take 90.07 → 10.05 ms, and the added default control
costs 3.33 ms. CPU increases from 0.53 to 0.56 seconds and peak RSS from 121520
to 122788 KiB. These are one shared-host pair, not a whole-CI improvement.
Setup and individual native-turn spans were not separately measured. The
3070 ms advanced across four independent case clocks is source arithmetic,
not elapsed time. Three native `setImmediate` boundaries remain; no native
provider conformance proof is replaced.


## Native robots-policy completion

The [robots completion evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-browser-robots-completion.json)
records five commands at source `a2b0cdb2`. The original 800 ms native robots
fetch remains. The test waits for its original `forUrl` promise, the original
matching main-frame interception handler, and destruction of the same native
page target on the same attached connection. Synchronous observers return the
original native operation promises. An actual forbidden HTTP arrival instead
returns control to the original no-hit assertion; an absent destruction event
does not conceal an escape.

The original retained-window test and the candidate both fail that assertion
when the real policy cancellation, post-policy abort guard and page closure are
removed together. Both additionally report a leaked target in their original
teardown check. Omitting the candidate completion fails an explicit diagnostic:
the actual robots lookup started and remains pending even though its handler
and page target have already finished. These controls establish this load's
causal boundary, not a global network drain.

The restored full file retains 14 tests / 66 expectations. The matched command
takes 9.28 → 8.98 seconds; the selected case takes 1105.38 → 844.33 ms. Its
actual completion wait is 561.22 ms, because the original fetch still has work
to finish after budget expiry. The removed 820 ms observation is therefore not
an 820 ms saving. CPU increases from 1.87 to 2.01 seconds and peak RSS from
191952 to 193836 KiB. Setup and the baseline wait span were not separately
measured; these are one shared-host pair, not a whole-CI claim.

At that recorded source, the other case retained its 1300 ms native observation.
It also allowed the real 1200 ms rate limit to become eligible before the original
next load's 300 ms budget. Handler completion and target destruction alone do not
establish that eligibility. The separate pacing evidence below covers both roles.


## Native pacing cancellation and subsequent eligibility

The [pacing completion evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-browser-pacing-completion.json)
records six commands at source `ec381c94`, after the robots change. The pacing
case retains its original native sleep, 300 ms page budget, Chrome interception,
HTTP requests and capacity assertions. Synchronous timer observers return the
actual native handle, preserve callback arguments and `this`, and restore full
global property descriptors. The supplied rate-limiter clock forwards production's
original sleep promise; no global clock or browser timer is advanced.

Completion requires the matching policy and interception-handler promises, the
same native page target's destruction, and the original pacing sleep's settlement.
An actual forbidden HTTP arrival instead reaches the original no-hit assertion.
That assertion precedes the added checks for native registration, cancellation
and callback suppression. The actual remainder plus the preceding clock read
minus the first grant must equal 1200 ms. Only afterward does the existing
rate-limiter clock's `now` offset advance beyond that grant's eligibility, allowing
the original next load to exercise real page capacity within its 300 ms budget.

The original and candidate both reject the same compound production guard fault
at the original late-request assertion; their independent teardown also detects
leaked targets. Omitting the eligibility advance fails the original next load on
its real 300 ms page budget, not the test runner watchdog. Removing production's
native `clearTimeout` fails the explicit cancellation assertion. Only after that
failure does cleanup clear the original outstanding handle, separately counted
in the diagnostic receipt. All production mutations were restored.

The full file retains all 14 cases and increases expectations from 66 to 73.
The matched command takes 8.93 → 7.63 seconds, summed bodies 8572.97 → 7258.24 ms,
and the pacing case 1664.57 → 366.44 ms. CPU takes 1.87 → 1.81 seconds, while peak
RSS increases from 192036 to 192472 KiB. These are one shared-host pair; setup
and the baseline 1300 ms span were not separately measured. The measured
completion await is only 0.020529 ms because its native events had already
arrived; it is not the whole case or native page-budget duration. The 879 ms
eligibility offset is logical time, not additional elapsed savings.

The restored observation records one native 1175 ms timer registration, one
production clear, no callback, and rejection of the original sleep promise. The
clock read occurred 25 ms after the first grant, preserving the full 1200 ms
pacing rule. Other native delay/crawl-policy cases remain unchanged. The final
source removes only diagnostic logging, timing and unused snapshot counters;
all original matcher expressions and seven added assertions remain. This is a
boundary for the inspected load and subsequent eligibility, not a universal
minimum negative window or a global browser/network drain.

## Selected native child lifecycle observations

The [native lifecycle evidence](evidence/test-wait-native-lifecycle-completion.json)
records seven selected commands at source `95b951aa`: seven cases and 28 expectations,
3.33 seconds of command time, and 106 immutable raw receipt entries. These are
source-specific observations, not a full child-process census or a speedup pair.
Original worker permissions, mounts, protocol stdout and assertions remain.

Three commands leave every test/source byte unchanged and use external syscall
tracing inside the ordinary-UID offline namespace. The version-probe shell's
original 20 ms sleep completes one syscall in 20.124 ms before its original exit
3 and exact stdout/stderr assertions. The closed-stdin fixture's original 50 ms
sleep completes in 50.161 ms before its late reply; its native pipe and fallback
assertions pass. Four separately identified 1 ms synchronous polls total
4.383 ms on that fixture's original parent process. Those polls map to the
previously observed row 336, not additional row 674 coverage. Ptrace overhead
and process topology affect these timings; they are not untraced cost estimates.

The governed peer trace follows both original shells through their namespace
transitions and successful exits. In this invocation, both readiness conditions
were reached before either 10 ms sleep call, so both observed sleep counts are
zero. The real protected-file handoff still executes. Complete traced lifetimes
support those scoped zeros; they do not show that future invocations need no
polling or that a missing trace segment should count as zero.

Two sync cases retain their original SSE bytes and use only their existing
writable control files for numeric observations. Each first child completes one
10 ms poll (10.126535 and 10.153390 ms); each released retry completes zero. The
reservation test appends metrics after its original end marker. The client test
appends only after release, after the exact `yes` readiness predicate has already
been consumed; the synchronous retry-launch forwarder captures the first record
before the next child overwrites that file. Final reads follow the original
response completion. Namespace PIDs repeat, so invocation identity comes from
actual launch/exit ordering. Added diagnostic I/O remains outside each child's measured poll spans,
but enclosing response and command phases include it; no binding, FD or write permission is added.

The selected 50-percent SDK hook case observes the original native registrations
and callbacks through its existing stderr channel. Its 20000 ms failure watchdog
has no callback at natural exit 0, 26.012092 ms after registration; no clear is
inferred. The original post-result 10 ms timer fires at 10.211114 ms and natural
exit follows at 10.303885 ms. The callback age differs from an exact await span,
which was not separately measured. The 80-percent case is unselected.

SDK instrumentation changes only the generated fixture runtime argument and a
temporary passive host observer. Numeric stderr bytes still feed the original
sticky error classification and tail before bounded, chunk-aware diagnostic
parsing; the entire stderr stream is therefore not byte-identical. Original
stdout protocol operations, native handles, callback arguments and assertions
remain, and both files were restored after observation. Missing natural-exit
records would remain missing rather than imply cancellation. None of these
receipts establishes a universal minimum delay or replaces native runtime proof.

The nested-ledger case retains its original owner and attached-worker death,
reservation refusal and recovery assertions. Parent and owner each register the
original 5000 ms watchdog and clear it without firing, at 61.759012 and
30.728070 ms from the registration call. Their original reader awaits complete
in 61.584364 and 30.577138 ms. Those spans overlap and cannot be added as command
cost. Each local span excludes its adjacent diagnostic writes, but child logging
can occur inside and prolong the enclosing parent wait and alter scheduling.

The attached worker's original 1000 ms interval registration is captured, with no
callback entry captured before its original SIGKILL. There is no inferred clear,
natural exit or completed 1000 ms lifetime. Its readiness JSON precedes interval
registration, so a missing registration record would remain missing. The observer
reads the existing inherited stderr pipe only after the original owner kill,
attached-worker kill and death polling, and final recovery assertion. No pipe or
permission is added. The ledger helper extends row 333's earlier caller evidence;
the attached interval adds row 722. Together with the repeated RTK row 336,
source-row overlap is explicit in the artifact rather than counted as new work.

## Consumed drafts: the native recreation fault

The [consumed-draft observations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-consumed-draft-observations.json)
keep a concrete failure and its controls separate from a clock-equivalence claim.
Changing `beginSend` to clear consumed words only for an unbound draft made the
original phone runtime case fail its final host-absence assertion. After the
correlated acceptance, the real default 800 ms callback uploaded those words
under a new draft id during the retained 1,500 ms observation window. Restoring
that guard passed all 28 assertions in the selected native case.
The other two pointer contexts were filtered, not newly qualified by this run.

An additive lower-layer case catches the same mutation on an additional PUT
under any draft id. It checks both sides of the default 800 ms save boundary,
observes the actual acceptance callback's zero-delay registration and firing,
and checks absence across backoff-sized horizons. It does not induce failures
or observe retry callbacks; the existing retry cases retain that responsibility.
The complete lower file passes 42 tests and 205 assertions, versus the original
41 tests and 169 assertions. Both command measurements rounded to 0.20 seconds;
the added case took 1.28 ms in the full run. These are additive proof costs,
not a measured speedup.

That source-bound experiment retained the native 1,500 ms window. Its initial
interpretation attributed possible later work to account-bound IndexedDB commits.
Subsequent source review establishes that this particular fixture does not mount
the account-binding composition, so that attribution does not apply here; see
[the combined completion proof](#consumed-host-draft-completion). The immutable
observation remains unchanged. The failing mutation establishes sensitivity to
one actual delayed recreation, not a minimum of 1,500 ms or a safety margin
obtained by subtracting 800 ms. Account-bound native persistence tests retain
their separate guarantees.

## Native runner and late-navigation boundaries

The [runner observations](evidence/test-wait-agent-runner-observations.json)
retain the original native contract suite. Its outer case passes all three
assertions requiring 24 passing child cases. Five normally exiting stand-ins
registered no 20 ms polls: their release-file condition was already true. Eight
other stand-ins registered actual 30-second hang ceilings. Their snapshots stop
at registration, before native termination, so neither cancellation ages nor
final callback counts are inferred. The 11.85-second command is not 240 seconds
of accumulated sleep. The observer preserves native handles and protocol output;
ordinary diagnostic file writes add disclosed overhead without new authority.

The [politeness boundary observations](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-politeness-boundaries.json)
retain two native Chrome cases and their 820 ms and 1,300 ms no-late-request
windows at their recorded source. Their handlers finished before awaited page closure, while the delayed
robots fetch completed after closure in the first case. Those are distinct
boundaries; neither awaited closure nor fetch completion proves that all browser
network work has drained. The two cases passed 11 assertions in 3.15 seconds of
command time. No target-destruction observation, mutation, minimum duration or
equivalent replacement was established by that observation, and neither window
was shortened in that source. Later native boundary replacements have their own
separate source identities and mutation evidence above.

The [maintenance gate observations](evidence/test-wait-maintenance-gates.json)
use the existing stderr channel in three governed workers, preserving exact
stdout, event files, permissions and error-context handling. The selected cases
pass 19 assertions in 1.30 seconds; 18 completed predicate polls accumulate
171.89 ms. That is observed gate latency, not a mandatory elapsed floor. The
serialization case retains its 150 ms negative window. Callers that turn stderr
into application progress events are outside this observation: injecting counters
there would change the protocol being tested.

Two [index observations](evidence/test-wait-index-observations.json) use stderr
already captured in the successful CLI result. The native deferred-refresh case
completed its original 700 ms fixture wait in 700.88 ms and passed its process
drain and writer-gate assertions. Its startup also logged `EINVAL` from the
version probe and governed-availability check, so this is selected native CLI
attribution, not governed-availability qualification. The capture case completed
its 30 ms overlap wait in 30.13 ms while retaining the exact operation log and
three coalesced success responses. Both sources were restored; their original
waits remain unchanged and no numerical minimum or savings is inferred.

## Consumed host-draft completion

The [combined draft evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-consumed-draft-completion.json)
records a native three-case comparison and actual registered-client controls at
source `1b2a2e81`. The browser captures the existing saved draft reference before
Enter, requires a positive acknowledged revision, and observes one new accepted
request naming that exact reference. It then awaits actual host consumption and
the scripted backend's receipt of the prompt. Both browser contexts remain live
through every original host-absence, empty-composer and exactly-one-prompt
assertion. A correlated receipt alone is not treated as a global drain.

The lower cases cover the temporal producers separately. The sending client's
accepted bound draft is checked across its actual zero-delay callback, both sides
of the default 800 ms save boundary and backoff-sized horizons. A held GET begun
before this client's send must not restore stale text or issue any later PUT.
A second live, clean client may receive an old GET after consumption, but neither
that copy nor its subsequent deletion refresh may upload under any draft id.
The fake host retains tombstones and actual request/body promise completion.
These horizon advances do not induce retry callbacks; existing failed-request
cases retain that responsibility.

Three faults distinguish those guarantees. The earlier bound-clearing fault
recreated words through the real 800 ms save and failed the original native
host-absence assertion; the same fault fails the retained lower any-id PUT
assertion. Source identities and the unchanged lower harness bind that historical
receipt to this comparison. Removing the post-GET host sequence fence fails the
original stale-text assertion before the new horizon checks. Removing the clean
host-deletion branch registers an 800 ms save, but actual refresh cancels it and
registers zero-delay work instead. That callback fires and uploads a rotated id,
failing the new any-id PUT assertion. It is not falsely reported as an 800 ms
callback firing. In Chrome, corrupting only the locally stored bound reference
leaves the outbound reference unchanged and fails the new exact-reference
assertion: saved revision 5 versus stored revision 6. All guards were restored.

| Matched full native file | Original | Candidate |
| --- | ---: | ---: |
| Cases / expectations | 3 / 84 | 3 / 96 |
| Command wall time | 97.54 s | 93.65 s |
| Bun-reported time | 97.46 s | 93.56 s |
| Summed case bodies | 48.514 s | 44.500 s |
| Setup including mandatory builds | 48.530 s | 48.591 s |
| Fixed final waits / accumulated time | 3 / 4.500 s | 0 / 0 s |
| CPU user + system | 95.61 s | 96.06 s |
| Maximum RSS | 1,235,444 KiB | 1,259,924 KiB |

The single pair shows a wall-time reduction while CPU and peak RSS increase.
Shared-host variation prevents attributing every command-time difference to the
removed waits. Four native commands, including the selected positive and fault
controls, cost 320.14 seconds. Four lower controls cost 0.75 seconds; both full
controls pass 43 cases and 300 expectations. These are local source-bound
receipts, not a claim about a later integrated tree's hosted qualification.

A preceding passive observation retained the original 1,500 ms window and all
native assertions. Its first 68.12-second run passed the test but captured
incomplete browser JSON. A 0.08-second synthetic console/file probe did not
reproduce the truncation and establishes no emitter cause or fixed output cap.
The corrected 65.32-second run wrote complete observations only after the original
assertions: both current documents, zero dropped records, and the original
1,502.03 ms window. Generated bundle bytes were retained to identify actual timer
owners. Added observers, promise reactions and synchronous diagnostic I/O have
real overhead; this is not a speedup pair.

Source review corrects an earlier interpretation of this particular fixture.
It mounts `BrainUiProvider` and `ChatPage` without the account-binding composition;
its account-bound local-work writes remain inactive. This follows the fixture,
connection writers and local-work guards, not `AUTH_MODE=none` alone. No runtime
account key was sampled. Real IndexedDB transactions occurred at startup, and
their precise service ownership remains unattributed. Consequently, this minimal
host-draft fixture does not establish account-bound local-work commit or hidden
branch coverage for other browser tests.

The final observed window contained SDK/turn-status timer activity and non-draft
GET/body completions, even though no draft publication, observed transaction or
focus/visibility/selection event occurred. Body settlement does not prove consumer
completion, and the observer's pending sets are not universal quiescence. The
replacement rests on the source-specific native and registered-client guarantees
above, not quiet snapshots, disposal, a shortened production setting or an
invented numerical minimum.

## Native sandbox download completion

The [download completion evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-html-download-completion.json)
records six commands at source `1b2a2e81`, following the earlier HTML navigation,
popup, form and top-frame work. All twelve expanded native cases and all original
matcher expressions remain. The two remaining 1500 ms download observations now
require positive native evidence for each original anchor invocation. Production
CSP, iframe policy, pointer actions and context lifetimes remain unchanged.

Each attempt starts a native Chromium trace immediately before its original
pointer click. Unique user-timing marks surround the unchanged synchronous
anchor call. Completion requires exactly one before/after pair on the same
renderer thread and document, and feature 2975 inside that bracket. Chromium's
actual sandbox-denial branch records that feature before returning without
starting the download. The artifact records inspected primary-source URLs and
hashes for local Chrome 140.0.7339.127 and the actual hosted-unit versions
154.0.8037.97 and 155.0.8059.39. Source review across those versions is separate
from current-head hosted execution.

Trace completion flushes recording; it does not drain the browser. The test
rejects lost records, a full capture buffer, missing markers, mismatched document
or thread, and ambiguous witnesses. Without a correlated denial, it awaits an
actual observed download so the unchanged original count assertions fail. It
never treats an absent event as success. Native listeners, trace watchdog and
session are cleaned up before the original context/browser/host cleanup. Future
Chromium changes that remove this evidence fail closed and require maintenance.

The original and candidate both reject the actual policy mutation that adds
`allow-downloads` to the served CSP and iframe sandbox. Both original native
anchor invocations are delayed 750 ms; each version fails the original frame
download count with one instead of zero. The candidate records no denial in
either context and observes the actual escaped downloads. Stopping the trace
before the original click fails the named exact-start-marker assertion, despite
a completed trace with zero loss. Delaying each real anchor invocation together
with both markers by 2000 ms passes, with 4039.66 ms combined boundary waiting.
Per-half await durations were not separately measured; the initial proposal's
per-half timing requirement is not claimed as observed. Both exact native
witnesses are captured after their delayed calls.

The full matched file changes from 12 cases / 134 expectations to 12 / 154.
Command time is 60.00 to 57.18 seconds, summed bodies 10.232 to 7.116 seconds,
and the download body 3704.61 to 691.32 ms. Mandatory setup/build takes
49.256 to 49.503 seconds. CPU user plus system is 95.52 to 95.18 seconds and
maximum RSS is 1248856 to 1243360 KiB. The original two windows total
3003.28 ms; candidate boundary awaits total 18.37 ms, because native events
can arrive before those awaits begin. Full trace-session lifetimes total
93.67 ms and overlap the clicks and boundary awaits. Neither number is
whole-test duration. The native anchor brackets themselves are 180 and 98
microseconds; these are a different, synchronous span.

All six commands cost 328.80 seconds; their 198 immutable receipt entries
include source variants, commands, original logs, measurements and restoration
identities. The earlier 54.07-second observer feasibility command retained both
1500 ms windows and is recorded separately with eighteen receipt entries.
Timing diagnostics and after-assertion trace-file writes are included in command
cost; final source omits those diagnostics. These are single shared-host
observations, not a whole-CI speedup or a universal minimum negative window.

## Continuity snapshot slot completion

The later integration with #1968 retains the old-slot completion boundary but
uses the delivered snapshot policy: after an asynchronous history read, status
names the current turn. The original captured-old-turn fault receipts below
remain historical evidence for their recorded sources. They are not mutation
proof for this changed server policy. Current tests retain #1968's current-turn
identity checks, queued-history cases and every final product assertion.

The [slot-completion evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-slot-completion.json)
records five native commands at source `1b2a2e81`. Only the two newer-turn
snapshot preparations replace their fixed 500 ms window and following two
frames. The original non-streaming UI predicate remains; a fresh native idle
frame must match both the original session and old turn before the existing
peer socket starts the successor. All three snapshot cases, every original
matcher expression, and all later streaming, answer/field identity, focus,
caret and no-extra-chat assertions remain.

A result can finish the UI stream before the backend promise and host
finalization finish. The scoped idle follows actual journal, governed and
failure-recording completion. With no queued request, the rest of this slot's
removal is synchronous before the host processes the later peer request. This
matters because a queued successor mutates the old slot's turn identity; the
held connection snapshot must retain the original identity. Neither unscoped
connect idle nor a no-slot resume response can satisfy the exact old-turn
predicate. This boundary does not establish general browser, React or storage
quiescence.

The control holds the actual production completion continuation for 2000 ms,
after its existing failure-recording await and before scoped idle, only for the
first snapshot prompt. Original preparation and the candidate with its boundary
omitted both fail the unchanged assertion that the held snapshot reports its
captured old turn. The intact candidate passes all later original assertions.
Synchronous observations order the actual hold release, exact old-turn idle
and readiness; the candidate awaits 2012.22 ms in that control. The temporary
production hold is absent from the restored and final source.

The selected baseline passes 3 cases / 30 expectations; the restored candidate
passes 3 / 32. Seven other expanded cases are filtered in each selected run.
These snapshot cases construct their own pages and do not call the initial
upload scene; their receipts do not qualify that separate upload scenario.
At that recorded source, the two later new-text preparation windows and all
three released-history negative windows remain, along with the original
drop/recover observations.
The selected window count changes from 13 to 11 and actual accumulated window
time from 6513.12 to 5511.63 ms. Actual new boundary awaits are 10.38 and 10.14 ms;
these are not whole-case durations. The corresponding post-window two-frame
observations also change from 13 to 11.

Command wall time is nearly flat: 82.85 to 82.69 seconds. Summed bodies change
from 33.858 to 33.050 seconds, while mandatory setup/build increases from
48.509 to 49.141 seconds. CPU increases from 93.14 to 94.22 seconds; maximum
RSS changes from 1250024 to 1247624 KiB. All five commands cost 362.04 seconds.
The artifact preserves ninety immutable receipt entries and actual per-case
selection, source hashes, native namespace guards, failures and restoration.
Observer timing/logging overhead is included. This single shared-host pair
shows neither a whole-file/whole-CI gain nor a justified numeric minimum for
the remaining negative windows.

The fixture's explicit configuration object omits the classification key, so
its classifier returns no blocks; that conclusion does not follow from auth
mode alone. The scripted backend emits no promotion event. Native local-work,
focus and render paths are not globally drained by the scoped idle, and their
later observation windows are unchanged.

## Continuity newer-turn preparation

The [preparation evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-preparation.json)
records a subsequent, narrow change at source `65d05a55`: the two newer-turn
preparations await their actual resync response before the existing finite-render
helper. At that recorded source, all three released-history negative windows
and every drop/recover window remain. The original selection, focus, answer/field
identity, streaming and no-additional-chat assertions retain their order and
observation interval.

Before the old turn is released, the test acknowledges that the connect snapshot
and every actual initial resume on the current socket have entered the held
backend read. It then records a fresh cursor. Only the old result's subsequent
resync can supply the current socket's replacing history and detailed completion
status while those original reads remain held. Peer connect history belongs to
another socket. The probe checks committed replay/current-turn state and the
acknowledged current draft as well as the bounded frame metadata. Synchronous
history/status reducers have run before the later page task; this is not a claim
that a microtask or matching frame counts drain arbitrary work.

The fixture observes successful native sends without replacing the native
WebSocket prototype or changing return/throw/argument identity. At that recorded
source only the two newer cases opt in; the subsequent recovery boundary also observes the quiet
case. Explicit teardown restores and verifies the fixture method's
complete descriptor or original absence; initialization failure also disposes
observation. The existing restore promise is awaited without flushing storage.
Native context writes can still follow scroll, selection or focus. This fixture
has one local writer, an unchanged acknowledged draft, no device-version action
or draft-referenced acceptance, and no account switch; the later negative windows
remain the proof for late native effects. There is no global storage drain.

The positive control delays the actual server `session_resume` response for
2000 ms, after its positive backend read and before response publication. Its
native hold completes before the new readiness boundary; all original later
assertions pass. Omitting only that readiness wait fails the added hold-finished
assertion while the response is still held, even after finite rendering. That
control does not reach the later product assertions. Its hold remains unfinished
at both teardown snapshots, and neither callback completion nor a process-exit
record is observed; source restoration does not establish cancellation or drain.
The separate captured-terminal/ended-guard mutation still fails the original
newer-stream assertion after the original final 500 ms observation.

The historical baseline passes 3 cases / 32 expectations; the restored candidate
passes 3 / 38, with the same seven other cases filtered. Exact original source,
configuration, harness and terminal mutations were verified before reuse.
The baseline fixture hash was checked after its original run, an inherited
limitation retained in the artifact. This is one historical shared-host pair,
not a simultaneous resource-controlled experiment.

Selected bodies change from 32.86182 to 32.23022 seconds; command time changes
from 82.13 to 81.07 seconds, including setup from 48.74872 to 48.32704 seconds.
CPU changes from 93.96 to 93.74 seconds and maximum RSS from 1245892 to
1239200 KiB. Actual fixed-window calls change from eleven to nine and accumulated
window time from 5508.43 to 4520.64 ms. Two original window-plus-two-frame calls
become resync readiness plus the existing finite-render loop; they are not
counted as retained pairs in the old counter. Restored readiness spans are
5.39 and 1.43 ms, followed by 221.74 and 228.21 ms of finite rendering.

Four corrected commands cost 264.26 seconds. An additional 47.79-second attempt
failed the mandatory build because a temporary control inferred a boolean as a
literal; no scenario or expectations executed. Its erased-only correction emits
identical JavaScript and passed exact-variant typechecking before execution.
Both that failure and its checker failure remain recorded. The 142.62 seconds
of reused original controls are historical cost, not new execution. The artifact
indexes 186 immutable receipt entries. The modest observed gain establishes no
whole-file/whole-CI saving or justified minimum for the remaining native windows.

## Continuity snapshot recovery preparation

The [recovery evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-recovery.json) records the
three held-snapshot recoveries at source `44d2aab6`. They await acknowledgement
of the current draft edit, admission of the actual current-socket resume and
connect-snapshot reads to their held backend gate, and finite rendering. At that
recorded source, all three drop and three final negative windows remain, as do the scene recovery
windows and every original action, matcher expression and test name.

The draft is filled immediately before drop; there is no assumed earlier save.
Its actual 800 ms save, failed request or zero-delay reconnect retry may overlap
the outage. A current positive host revision and matching edit acknowledge the
content. Busy serialization and host-sequence checks fence older save/list/get
continuations. This does not claim that all timers are cleared or native storage
has drained. Initial restore is awaited without flushing; later context writes,
selection, focus and captured-history effects retain their final observation.
The quiet case keeps its first backend turn live and its initial history held;
it does not require the newer-turn resync. Answer-delivery replay sends ask
responses/status requests, not chat messages; ordinary chat resend requires an
explicit action. The original no-additional-chat assertion remains unchanged.

A quiet-turn control holds the actual successful save continuation for 2000 ms,
before current-generation checking and saved-state publication. Readiness waits
1717.08 ms and all original downstream assertions pass. Omitting only that wait
fails the added completion assertion while the save remains held. This diagnostic
runs **before** finite rendering and does not reach later product assertions.
The hold is still unfinished at the last pre-close snapshot, with no observed
completion event; context closure does not prove cancellation or drain. The same
captured-terminal/ended-guard fault separately fails the original newer-stream
assertion after the retained final window.

The historical restored baseline passes 3 cases / 38 expectations; the new
candidate passes 3 / 41, adding the existing observer setup/cleanup checks to the
quiet case. All seven other cases remain filtered. Exact test/fixture,
production, configuration and harness identities bind reuse; the older terminal
fault stays explicitly historical. In this single shared-host pair, body time
changes from 32.23022 to 30.93437 seconds and command time from 81.07 to 79.70,
including setup from 48.32704 to 48.24153. CPU changes from 93.74 to 93.07 seconds,
while maximum RSS **increases** from 1239200 to 1243784 KiB.

Actual fixed-window calls change from nine to six, with accumulated time from
4520.64 to 3003.61 ms. Their three frame pairs are replaced by existing finite
rendering, not retained under the old counter: frame pairs change from nine to
six and finite-render calls from eight to eleven. The three restored readiness
spans are 1.36, 1.43 and 1.09 ms, followed by separate finite-render work. Four new
commands cost 258.14 seconds; the reused 81.07-second baseline and 60.49-second
original fault are not new execution. The artifact indexes 179 immutable receipt
entries. These observations establish neither a whole-CI saving nor a justified
minimum for the remaining native windows.

## Continuity snapshot drop preparation

The [drop evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-drop.json) records a narrow
change at source `7e5bfa2a`: three snapshot drop preparations use the existing
finite-render helper after the original native offline, status and visible-banner
checkpoints. Scene drop observations remain unchanged, as do all three snapshot
final windows and every original matcher expression and test name.

These snapshots contain no held uploads, confirmed shares or held composer sends,
and make no immediate offline geometry or banner-position assertion. The SDK
has no queued chat outbox. Its close/status handling and the actual reachability
request remain native; the existing unreachable sample is not called a newly
numbered probe. The current draft may still be saving: its acknowledgement and
held-resume admission remain owned by the recovery preparation. The original
no-additional-chat interval and final streaming, node, focus, text and selection
oracles remain. This does not substitute elapsed recovery time for a proof of
no asynchronous work.

Finite rendering covers the helper's native animations, fonts and existing
composer/transcript geometry. It does **not** certify completion of every Motion
JavaScript banner animation. The unchanged visible-banner checkpoint suffices
for this preparation; scenes that inspect offline geometry retain their window.
The helper and its real finite-animation control are byte-identical to delivered
source `fd8f030f`. The historical two-frame mutant failed the named original
animation-finished assertion, but its driver did not prehash the full executed
source or record the current explicit offline namespace. That limitation remains;
the unchanged positive helper control runs again under the current harness.

The same real captured-terminal/ended-guard fault fails the original streaming
assertion with 11 expectations reached. Restored execution passes the three
snapshots plus the helper control: 4 cases / 43 expectations, with six other cases
filtered. The three snapshot bodies total 30.08234 seconds versus the historical
source-matched 30.93437 seconds. The extra helper case takes 336.51 ms. Whole
command time is 79.69 versus 79.70 seconds, but these commands select different
case counts: this is not an equal-selection command or resource gain. Setup
increases from 48.24153 to 48.76674 seconds and CPU from 93.07 to 93.82 seconds;
maximum RSS changes from 1243784 to 1231080 KiB. Shared-host load is uncontrolled.

Fixed-window calls change from six to three, with accumulated time from 3003.61
to 1501.63 ms; their frame pairs change from six to three. The three drop render
spans are 228.96, 230.41 and 228.87 ms. Total render calls include the additional
helper case and must not be attributed solely to the replaced sites. Two new
commands cost 138.88 seconds. The artifact indexes 125 entries: 68 new receipts,
32 reused baseline entries, 23 historical original-fault entries and two preserved
historical helper files. No remaining-window minimum, whole-file speedup or
whole-CI gain is established.


## Rejected snapshot selection observer

The [fifth study](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-continuity-selection-completion.json)
remains immutable historical evidence for candidate `18451a1a`. The 2026-10-15
complexity review withdrew that implementation from PR #1961. At withdrawal, the
runtime test and fixture returned byte-for-byte to `d7b10393`, retaining the first four
completion slices and all original product assertions. The three final snapshot
observations again use their original 500 ms windows and frame pairs. This is
preservation of existing proof, not a finding that 500 ms is a sufficient minimum
or completion of #1855's remaining wait-design obligations.

The observer proved a stronger, fixture-specific completion boundary: the exact
selected native context commit, its local-work publication and every released
history response. Its postcommit/error omission controls failed added completion
diagnostics before the original product assertions; the selection cancellation
control failed the added readiness gate. The original and candidate both caught
the exercised terminal-policy defects at their original product assertions.
Those results do not demonstrate additional product regression detection from
the observer. The separate old-host completion slice does: delaying actual host
finalization makes the original captured-turn assertion fail, while its explicit
host-slot boundary preserves the intended race.

The rejected slice added 177 net test/fixture lines, including a 127-line observer
coupled to partition callbacks, context-key construction, fork counts and the
exact `status.setState` publication shape. It also needed an escaped-stream path
to keep its readiness gate from hiding a terminal fault. These costs outweigh
the demonstrated benefit here. A plain `pending === false` check would lose the
correlated commit/publication boundary, and forcing `snapshotNow()` would alter
the background path being tested; neither is substituted. The
[historical implementation](https://github.com/schlessera/brain-kit/blob/18451a1a252cddc2c6e9b121a0a2942dd6dbf201/packages/ui-react/tests/fixtures/continuity-selection-observer.ts)
remains available with its recorded controls and limitations.

The historical equal-selection pair was 4 cases / 43 expectations versus 4 / 49:
three snapshot bodies 30.08234 → 29.36794 seconds, whole command 79.69 → 78.83
seconds, CPU 93.82 → 93.49 seconds, and peak RSS 1231080 → 1249220 KiB
(+18140 KiB). The 783.27 seconds of new native command cost includes the rejected
128.35-second fault attempt. All 429 receipt entries and failed controls remain
preserved. Shared-host load was uncontrolled; no whole-CI gain or new performance
measurement follows from withdrawing this slice. Later work was still pending
in every final lifecycle snapshot, so the rejected observer never established
global quiescence either.

## Receipt watchdog registration and native completion

The [receipt watchdog evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-answer-receipt-watchdog.json)
records a source-frozen study at `c9522333`. The lost-receipt case still answers
through the real browser UI, drops the first actual host receipt, observes the
original Awaiting and Answered states, and requires one backend settlement.
Its original `elapsed >= 4500` expression now measures page logical time rather
than host wall time. Independent default registration and before/at callback
assertions own the five-second policy; this is an explicit change in guarantee
distribution, not unchanged wall-time semantics.

The observer identifies the receipt timer from a successful routed client send
for the exact request on the same synchronous stack, captures its actual
submission, and later asserts matching receipt/status identities. It observes
the existing Playwright route, which forwards to the native host socket, and
resolves the actual inherited send descriptor owner. Constructors, instances,
prototype chains, argument counts, return/throw behavior and timer handles stay
intact. Extra same-stack registrations fail the ownership assertion; numeric
matching or callback text is insufficient (`installReceiptWatchdogObserver`,
`packages/ui-react/tests/fixtures/receipt-watchdog-observer.ts`). The actual
manager arms after send and later probes liveness before asking for the same
submission (`async function send(`, `packages/ui-react/src/lib/answer-delivery/manager.ts`;
`armWatchdog`, `packages/ui-react/src/lib/answer-delivery/manager.ts`).

The candidate checks the independently required 5000 ms registration before
pausing at its actual deadline minus one millisecond. It observes no callback,
no status query and the unchanged Awaiting state, then advances one millisecond.
The candidate checks accepted-receipt identity, a matching native pong, and
actual clears of the rearmed receipt timer and known ping timer before advancing
again. The rearmed receipt clear is checked before the pong wait. Another
5001 ms progression must not deliver a retired receipt callback or another
answer. Native storage, Web Locks, sockets and host clocks remain real. The
installed clock coalesces due UI/interval callbacks at the pause target; this
does not establish unchanged display cadence, animation completion or global
quiescence. A missed deadline fails closed.

All four controls fail for their intended reason: 4999 and 5001 registrations
fail the default assertion; removing both receipt and forget clears fails the
actual cancellation count; removing the watchdog status query reaches the named
five-second native completion cap after the actual callback and pong. Every
original matcher expression and case name remains in order at that recorded
source. Its full file has 20 cases and changes from 111 to 136 executed
expectations. One original
first-send matcher belongs only to a premature-keyup fault branch, explaining
why the initial static 112/137 prediction was wrong; its rejected checker and
separate baseline revalidation are preserved without a baseline rerun.

The final matched full-file command changes from 40.80 to 34.32 seconds, summed
bodies from 39.29669 to 32.65204 seconds, and the lost-receipt body from 6.28103 to
1.41684 seconds. The target-specific observed reduction is 4.86419 seconds in
this single pair; it is not an exact causal estimate. Other case variation is
separate. Setup increases from 1002.930717 to
1147.687937 ms. CPU falls from 14.11 to 13.68 seconds and maximum RSS from 581552
to 579116 KiB. The candidate's measured recovery operation takes 332.045083 ms
while logical elapsed is 5093 ms; these spans are not the whole case. This is one
shared-host pair, not a whole-CI speedup or a universal minimum wait.

The six final commands cost 56.74 seconds. All ten native commands cost
173.46 seconds, including the reused 40.80-second baseline, an intermediate
35.86-second full pass, and two unexpected diagnostic failures: 36.60 seconds
for incorrect own-descriptor assumptions and 3.46 seconds for a stale pause
sample. Neither failure is mutation proof. The 326 immutable receipt entries
retain those failures, their exact sources and every restoration. Diagnostic
capture adds a post-oracle/failure page read and synchronous host writes; it does
not clear timers or manufacture cancellation. The functional change adds 159 net
lines, including an 88-line helper coupled to the reviewed routed-send and clock
semantics. Other answer cases and the separate late-principal coverage were
unchanged in that source-frozen study. Later integration retains the separate
principal-read distribution and seven added Other-answer cases; those changes
and the new mandatory fixture build are outside this historical timing pair.

## Renderer phase scheduling with browser doubles

The [phase-clock evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-renderer-phase-clock.json) records
#1947's paired study on base `4e4a663f`, using Bun 1.4.2 on one shared Linux
host. Production renderer/semaphore bytes are identical in both arms. The
all-double policy fixture retains its original 15 cases and 82 expectations,
adds registered-deadline, cancellation, overlap and failure-cleanup checks, and
executes 16 cases / 184 expectations. Existing native Chromium proof, production
options and the fixed 2000 ms browser-cleanup bound are unchanged.

Only this fixture's global timeout descriptors are temporarily replaced. Real
promise continuations and native event-loop turns execute between logical
callbacks. Each driven phase first asserts its actual pending registration;
queue, acquisition, rendering, idle and cleanup retain their requested values.
Just-before/due checks, independent overlapping allowances, idle rearming and
cleared handles are explicit. Late resolutions drain ready promise jobs before
checking actual fake-resource close/configuration/capture effects. This finite
promise-only fixture does not use an event-loop turn as a general IO completion
signal. Outer failure ceilings remain native. Teardown shuts down every owned
renderer, drives registered deadlines, checks that none remain pending, and
restores complete descriptors in `finally`, including after a synthetic failure.
This proves scheduling policy with doubles, not native browser cleanup duration.

The uninstrumented full command changes from 3.15 to 0.11 seconds; summed case
bodies change from 3024.55 to 6.96 ms. The focused wedged-cleanup command changes
from 2.13 to 0.11 seconds; the slow-launch/overlapping-render pair changes from
0.51 to 0.11 seconds. These are separate scopes, not additive savings. Full-file
CPU is 0.21 to 0.14 seconds and maximum RSS is 54524 to 56068 KiB; this single
shared-host pair establishes no reliable CPU/memory effect or whole-CI gain.
The one frozen dependency install reported 9.57 seconds and is excluded from
these commands; no build is needed. Wrapper/preload/module loading remain in
command totals and outside body totals.

Separate instrumented runs observe 136 native timeout registrations in the
baseline. The candidate observes 92 logical registrations (18 fired, 74 cleared)
and 33 native failure ceilings, all cleared without firing. The added idle
restart and failure-cleanup control explain changed event counts; these are not
one-to-one event inventories. Original waits and watchdog spans overlap and are
not summed as savings. Full raw receipts and requested-value/state counts are
in the evidence. Instrumentation is absent from the functional test.

Wrong requested deadlines, wrong rendering phase, missing cancellation and
missing idle rearm each fail registration/state assertions. One-millisecond
early/late scheduler faults fail before/due checks. Removing expiration guards
fails the original late-content `screenshots == 0` assertion (received 1);
duplicating native fake-browser close fails the original close-count assertion
(received 2). Omitting descriptor restoration fails the failure-path control.
Two narrower mutations survived independent safeguards: deleting only the
post-content check still leaves later checks, and removing close memoization
alone does not duplicate the selected closer invocation. They are retained as
limits of those controls, not claimed as detected faults. All mutations were
restored before the passing paired candidate run.

## Expanded replay-card preparation

The [replay-card evidence](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-replay-card-readiness.json) records
#1948 at source `11655e165`. All sixteen finished/live, split-run/text, width and
theme cells remain. The separate two-cell suffix body, transient-removal
observer, native painted frames, geometry, scroll, focus and no-send proof are
byte-identical. All nineteen original matcher expressions remain unchanged.

The three expanded-card preparations observe the actual committed summary,
visible tool header or expanded input. Message shells reach opacity one and an
identity transform; the detail's Motion owner reaches inline `height:auto` and
opacity one. The helper checks fonts and re-enumerates current finite native
effects on every painted poll, including pending and paused effects. It does
not swallow rejected animation promises or assume cancellation is completion.
The native cancel/replacement control uses a transform independent of those
opacity/height endpoints; removing the animation guard fails its finished-state
assertion. The layout project's original reduced-motion setting remains, and
these measurements do not claim a full-motion duration was exercised.

Source review limits the completion claim: these ephemeral roots have no
local-work restore, never invoke tracked-session opening, and expand tools
through direct committed handlers. The helper is not a general quiet-period
oracle. Reconnect/replay remains driven by the original fault-network double
inside the native rendered browser. No native host/socket proof is invented.
The expanded fixture registers cleanup before partial setup and attempts every
owned cleanup even after a failure, preserving errors. Native failed-assertion,
throwing-dispose and pre-host setup controls verify disposal, exact global
WebSocket descriptor, theme and viewport restoration, and DOM/style removal.
The unchanged suffix theme-restoration defect is separately tracked in #2021.

The final instrumented pair runs 18/19 cases with 636/702 Vitest assertion calls;
those counters include polling and locator internals. The candidate adds one
helper control. GNU host command time changes from 34.84 to 17.51 seconds;
Vitest time changes from 29.83 to 12.54 seconds and reported test bodies from
27.65 to 10.58 seconds. Setup is 9/8 ms and import is 1.26/1.12 seconds. The forty
preparation waits consume 20004.3 ms; forty readiness calls consume 3187.0 ms.
Old frame pairs follow their wait counters, while readiness includes its frames:
these are not identical span units or additive whole-command savings. Both
500 ms suffix windows remain (1000.3/1000.4 ms observed). This is one shared-host
pair with an additional control, not a guaranteed twenty-second or whole-CI gain.
GNU CPU/RSS cover only host Node/Docker-client processes; browser container
CPU/RSS are unmeasured. Private dependency installation and build are separate.

Delaying the real expansion handler by 150 ms passes with readiness and fails
the original expanded-before-fault assertion when readiness is bypassed. Native
next-frame remount and focus-steal controls after recovered status fail the
original header-identity and composer-focus assertions. They establish those
oracles' sensitivity, not the absence of arbitrary future callbacks. All faults
are restored. The initial shared-cache Vitest instrumentation from #1980 and a
font-cache permission setup failure are retained as diagnostics; qualification
uses fresh private-cache copies whose Vitest chunk matches the independently
integrity-verified npm archive, plus an owned font-cache directory. Shared
caches and the lockfile are unchanged.

## Cold-capture Record readiness

The [cold-capture receipt](https://github.com/schlessera/brain-kit/blob/9c378f1e87fc551299804dac5626281d36daabb2/docs/process/evidence/test-wait-cold-capture-readiness.json)
attributes the original command to `abe5086df48883bc270a36edb127b05519398332`
and records the candidate command hash, exact control diffs and native logs.
Storage recovery enables the Record control; the earlier locked-inventory
assertion already requires its subsequent refresh. The gate directly renders
the local screen. Neither that screen nor its Button has an entrance animation.
A native trial click checks the actual enabled, visible, stable pointer target
before the original fine-pointer focus/Enter or coarse-pointer real click.
The heading and Stop-and-save focus assertions remain separate observations.
This readiness check does not drain arbitrary future callbacks.

Both full files pass all 31 original cases: sixteen width/theme/pointer cells
and fifteen boundary cases. All 68 authored assert expressions are unchanged.
The changed preparation executes twenty times: the sixteen cold cells plus
reauthentication, Continue while recording, disposal and failed live discard.
The three separate reauthentication 350 ms waits, twenty native 1,300 ms audio
waits, three 150 ms negative windows and 200 ms disposal observation remain.
No native media clock, production behavior, discovery or matrix changes.

One serialized shared-host pair in the pinned Playwright 1.63.0 image measures
74.62 → 66.83 host command seconds, 69.37 → 61.52 Vitest seconds and
68.65 → 60.71 test-body seconds. The removed preparation spans total
7,009.820 ms. Candidate trial spans total 602.225 ms across twenty calls,
including twelve relocated fine-pointer trials and eight new coarse trials;
the original fine trials were not separately timed, so this is not net added
work. Native audio spans remain 26,014.908 / 26,015.803 ms. Vitest setup/import
is 8/5 versus 9/6 ms; worker, server, cache, storage and media setup also occurs
inside the per-case spans. GNU CPU/RSS describes only the host wrapper/client,
not daemon-owned browser processes. Browser CPU/RSS and cgroup quotas are
unmeasured. An initial passing invocation waited for build ownership and is
preserved separately, outside the matched comparison. These observations are
not a performance guarantee or inferred whole-CI saving.

A temporarily disabled native target, released after 700 ms, passes both input
paths. Skipping the trial makes the original keyboard interaction fail to
reach recording; this is an interaction timeout, not an audio assertion.
A held-disabled target reaches the trial's enabled-state diagnostic. Delaying
the production recording-focus effect fails the original Stop-and-save focus
assertion. Dropping actual media deliveries fails the committed-audio assertion;
mounting protected content on reachability fails the explicit-Continue assertion.
Every fault closes its browser context and loopback server; restored fine and
coarse controls pass. Temporary sources and DOM state are confined to those
controls and restored. Narrow dark/light screenshots were inspected with the
original accessibility, fitting, privacy and recording assertions retained.

## Remaining source review rows

The [review partition](evidence/test-wait-review-partition.json) pins the
#1855 accounting row by row. The
[operational basis](evidence/test-wait-operational-basis.json) leaves 122
source-family rows awaiting caller or site attribution: 83 file receipts that
still need exact site mapping and 39 shared helpers that still need their
callers. Delivered observation records attribute an observed count or span to
46 of them:

- #1951: 10 rows
- #1953: 19 rows
- #1959: 9 rows
- #1954: 8 rows

Without #1954 that is the 38 published at #1959, and with it the 46 of the
2026-10-15 accounting.

Three kinds of record are not counted:

- The canvas rAF counts, which the record itself labels as inference.
- A rejected diagnostic attempt.
- Timers whose observations list three candidate sites at once.

A shared file-path rule assigns each of the remaining 76 rows to exactly one
inventory: browser rows to #2632, native-process rows to
#2631, and every other row to the in-process inventory, #2630.
`tests/test-wait-review-partition.test.ts` recomputes the selection, the union
and the rule from the cited artifacts. It also checks that every remaining row
has one complete review.

Each review pins the row at `444174de8`. That means the current line and source,
the enclosing declaration, every caller (aliases are followed to their callers,
and embedded programs to the code that writes or spawns them) and the file
hash. It names any existing owner and closes with one of two outcomes:

- **An observed outcome.** These come from selected runs under the test
  preload: browser runs use the offline launcher with Chrome required.
  Instrumentation was restored byte-identical and its hashes are recorded.
- **A non-elapsed classification.** Its source basis or labelled control-flow
  inference is recorded. A non-elapsed classification does not imply a
  completed elapsed minimum.

| Inventory | Rows | Classification | Owners and retirements | Follow-ups |
| --- | --- | --- | --- | --- |
| #2630 in-process | 23 | 11 fixture holds ended by cancellation, 4 killed keepalives, 3 logical scheduler declarations, 3 observed, 1 polling cadence, 1 natural-exit hold; 8 rows with selected runs | Rows 14 and 17 sit on #1943's private contract clock. Row 16 keeps native time under [private conformance counterexamples](#private-conformance-counterexamples). Row 718 is in the experiment entry of the [attributed inventory](#attributed-source-inventory). None retired. | #2634, #2635, #2637 |
| #2631 native-process | 44 | 18 observed, 9 fixture holds ended by cancellation, 7 killed keepalives, 4 never-executed strings, 4 polling cadences, 1 failure ceiling, 1 retired; 21 rows with selected runs | No owner. #1939's controlled deadlines cover `boot-probe-deadline.test.ts` only. Row 679 was retired by `7d1a31d09` (#2069). | #2634, #2636, #2637, #2638 |
| #2632 browser | 9 | 2 observed, 2 cancelled background frame workloads, 1 frame readiness report, 1 failure ceiling, 1 polling cadence, 1 SIGKILL-ended hold, 1 retired | Row 76 was retired by `615b97f50` (#1930), owned by #1929. | #2639 |

Each review records its own inventory-specific evidence:

- **Failure ceilings and watchdogs** name the condition that wins in passing
  runs.
- **Native holds** record how they end: natural exit, cancellation or SIGKILL.
  Where a selected run was made, they also record the observed lifetime.
- **Browser rows** name the animation frame, media, policy-event or effect
  clock they depend on. Only row 193's page timer would advance under JavaScript
  timer control, and advancing it would not complete the account effect it
  stands in for.

The follow-ups are bounded children of #1849:

- **#2634:** five version-probe cases spend the production 5 s deadline in real
  time.
- **#2635:** two contract counterexamples spend native deadlines.
- **#2636:** the tmpfs floor case waits about 28 s for the real observation
  tick.
- **#2637:** the ws-scope-caps freeze assertions read a heartbeat file that
  never exists on the host, so both of them compare zero with zero. A
  host-side diagnostic run recorded the missing file; it is not counted as an
  observation of the writer loop.
- **#2638:** the worker-state fixtures hold turns with fixed shell sleeps.
- **#2639:** a 100 ms account-clear yield.

No test, fixture or production timer changed here.

## Native witnesses and controlled probe deadlines

The scope adapter fixtures write their heartbeat into the worker's writable
turn temp. The host reads that same file through the launched worker's retained
tmpfs handle. Tool events start only after two native writes; the freeze checks
assert a positive witness and retain the real 150 ms no-progress window. Reading
a missing file as zero cannot establish a freeze.

The running small-tmpfs fixture samples real `statfs` until its native writer
crosses the 2 GiB floor, then advances the registered journal interval through
14,999 and 15,000 logical milliseconds. Retention, the 200 ms native freeze
window, Continue refusal and Stop remain real. Its report separates writer,
floor-crossing, dispatch and receipt timings. The paused-floor variant retains
its existing native scheduling.

Five version-probe cases control only their registered 5,000 ms primary deadline.
The SDK and Claude cases bind the registration in `probeVersionCommand`; the
governed CLI cases bind `runMaintenanceWorker` after observing their actual
wrapper child. The callback owner and unchanged default are checked before
delivery. Real output reads or wrapper readiness precede the 4,999/5,000 ms
boundary; native completion precedes the 5,001 ms duplicate-delivery check.
Cleanup budgets, signals, group sweeps, reader closure and natural host exit
retain native execution. Complete timer and spawn descriptors are restored on
failure, and an unconfirmed probe's host-exit case restores observers without
performing fixture cleanup inside that host. The separate boot-probe suite's
native deadline controls retain their existing ownership.

## Diagram stress-capture budget

Maintainer ruling #2402 (2026-10-30) gives only the 1,024-note
`literal to grouped full notes capture` and `authored narrow grouped notes capture`
cases 30 seconds: light, dark and print in Chromium and WebKit, twelve cases.
This is a screenshot stress budget, not a product latency target. All other
case defaults and geometry budgets remain unchanged. The complete body stays
inside the clock, including retained-root updates, full notes and indices,
real styles/fonts and the original capture. Whole-case ownership, offline
guards, artifact names, dimensions/options and DIAGRAM_CAPTURE_STAGE timing
receipts remain required. Historical 15-second failures remain evidence;
a local pass does not establish worst-case headroom or release clearance.
