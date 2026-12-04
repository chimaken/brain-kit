# Theme parity coverage

Storybook owns reusable light/dark layout and interaction parity. Both
`storybook` and `storybook-light` execute the same story assertions and axe
gate with the pinned browser and fonts. A rendered image alone is not an
interaction oracle. Numeric bounds below are identical in both projects;
colours may differ, but accessibility is checked independently in each.

## Coverage map

| Guarantee | Central stories and assertions | Independent cases |
| --- | --- | --- |
| Intended theme actually paints | The preview's `afterEach` compares the runner's independent expected theme with resolved globals, the decorator's `data-theme`, and Chromium's computed `color-scheme`. | Story-level globals and `parameters.themes.themeOverride` are explicit overrides. `Blocks/In print` intentionally remains print in both projects; it is print coverage, not light/dark coverage. |
| Geometry, overflow and wrapping | `Chrome/ComposerRow/BothHalves320`, `BothHalves390`, `BothHalves900`: 8px gutter, 94px row, bottom alignment. `Chrome/SessionStrip/Phone320`, `Wide`, `LongContent`: state text fits, narrow two-line layout, long title truncation. `Chrome/PendingFollowUps/LongPrompt`: full text fits its half, at most 280px. | Narrow and wide component containers exercise different layout branches; every state need not repeat every width. |
| Composer sizing | `Chrome/Composer/GrowsWithNewlines`, `GrowsOnSoftWrap`, `StopsAtTheCap`, `StopsAtMaxRows`, `ShrinksBackAndRendersOnce`: newline floor, soft wrapping, 96px/default and custom cap, overflow scroll and shrinking. | Newline, soft-wrap and capped text are different sizing inputs. |
| Focus and tab order | `Chrome/PendingFollowUps/Keyboard`: Tab enters the one-stop group, arrows rove, Escape/Enter toggle full text. `Chrome/SessionStrip/Overflow` and `Chrome/PendingFollowUps/Three`: sheet focus and restoration. | The two groups have different keyboard behavior. Native pointer/media behavior remains in the pointer projects. |
| Input and selection in consumer CSS | `Conversation/Composer theme/Phone`, `Wide`, `Offline`: focus, a nonempty selected range, replacement in controlled state, clearing/typing and shrinking to one line. | 320px ready/offline and 720px ready: width and disabled state are independent inputs, not a Cartesian expansion. |
| Enabled/disabled and click/keyboard behavior | `Chrome/Composer/EnterSendsShiftEnterDoesNot`, `SendButtonIsOperable`, `Streaming`, `Reconnecting`, `Offline`, `Dictating`; consumer composer stories assert Shift+Enter does not send, Enter/click do send, and offline Enter/programmatic click remain inert while computed pointer events are disabled. | Streaming changes the action to Stop; offline and dictating impose different editing restrictions. |
| Attachments and actual consumer composition | `Conversation/Composer theme/Phone`, `Wide`, `Offline` mount the actual `ComposerView` with built consumer CSS in a shadow root: 64×64 attachment, removal, column width, no horizontal overflow, 96px cap and shrink. `Chrome/Composer/Recall` and `AttachIsAMenu` retain recall removal and attach callback/order assertions. | Kit CSS cannot satisfy missing consumer Tailwind classes inside the shadow root. A matching `data-theme` ancestor inside each shadow tree and its computed `color-scheme` are asserted, so consumer theme selectors participate. The attachment is an inline fictional fixture with no network dependency. |
| Follow-up/session rows in consumer CSS | `Conversation/Session theme/Phone`, `DesktopPane` mount actual `ChatComposerRow` and `SessionsPane`: pending pill is 44px and right-aligned, both tracker identities appear, phone row is 94px, desktop pane is 280px, no overflow, tracker Enter/click invokes the right identity. | Phone strip and desktop pane are distinct rendered implementations. The fixture supplies the branch explicitly; ChatPage's 1280px branch selection stays in runtime proof. |
| Empty, collapsed and overflow states | `Chrome/ComposerRow/Absent`, `LeftEmpty`, `KeyboardUp`; `Chrome/SessionStrip/Empty`, `Collapsed`, `AllStates`; `Chrome/PendingFollowUps/None`, `KeyboardUp`, `Three`, `Many`. | Zero, one/two and overflow records select distinct structures. State words, order, focus, counts and row dimensions are asserted where relevant. |
| Colour and accessibility | The unchanged preview `a11y.test: "error"` gate applies to both projects, including consumer shadow trees. Existing sanctioned per-story exceptions and their independent contrast tests remain. | Passing geometry does not replace contrast, accessible names or image baselines. |

The added consumer assertions start at (`Phone`,
`packages/ui-kit/stories/conversation/ComposerTheme.stories.tsx`) and
(`Phone`, `packages/ui-kit/stories/conversation/SessionTheme.stories.tsx`).
The existing story files are under `packages/ui-kit/stories/chrome/`.
 No runtime assertion is removed by
establishing this map.

## Account and journal consumers

`Conversation/Account theme` and `Conversation/Journal theme` mount the actual
`AssociateRecordings`, composed `PasskeyTab`/`LocalWorkDialog`, and
`TurnJournal`. Their document uses the built consumer stylesheet with the kit
preview utility sheets disabled for the fixture lifetime. Pinned fonts remain
installed. The native dialog implementation renders inline: its top-layer box
belongs to the same document and inherits the intended `html[data-theme]`.
These cases do not use a shadow root or a narrow container as viewport proof.

Each case verifies `innerWidth`, the actual 900px pane media query, reduced
motion and computed `color-scheme`. `Account theme/Phone320`, `Phone390`, `Laptop900`, `Desktop1280`
use all four original widths; `Journal theme/Phone` and `Desktop` use
320/1280px. Both Storybook projects run all six stories (12 executions). They retain the
unchanged addon accessibility gate and additionally check every transient
state/dialog with the runtime's WCAG A/AA rule tags, including contrast.

The fixture guards against concurrent ownership of one document. Storybook
portable-story teardown and a Vitest test finalizer restore the original
stylesheet disabled states, viewport and media, and unmount/dispose consumer
roots, including after an assertion failure. The default runner keeps file
parallelism disabled; different projects have independent browser contexts.
Mock responses and inventory rows prove presentation and action dispatch only.

The following maps the account and journal assertions to central presentation
proof and native ownership. The account runtime uses 320px dark, 390px light,
900px dark and 1280px light, each with both fine and coarse pointers. The journal
runtime uses 320px dark and 1280px light, each with live and replay receipt
arrival, and both widths for steering and conflict operations. These
deterministic cells retain every native oracle below; the central stories own
the additional theme presentation checks.

| Source case and oracles | Central presentation oracle | Native boundary retained |
| --- | --- | --- |
| `association-signout-runtime.test.ts`, `explicit association and scoped sign-out`: viewport/pointer, association title focus, no default selection, manual reopening empty; `accessible` helper's nonempty controls, ≥44×44 and scoped axe | All four account stories assert actual viewport, title focus, two named choices unchecked, disabled Add, selection changes and cancellation, empty manual reopening, actual controls ≥44×44 and scoped axe for association and sign-out. | Each original fine/coarse pointer condition at every width; update-reload hold; Not now retains both records; reload does not repeat association; retained audio still decodes. |
| Same case: sign-out's separate recording/transcript, accepted-receipt, draft and staged-reference warnings; optional deletion unchecked; Keep working focus; viewport bounds; cancel | All four account stories assert all four warning categories, unchecked optional deletion and its toggle, default Keep working focus, dialog/document bounds, cancel returns to opener without calling the fixture sign-out action, reopening resets deletion consent. | Count provenance from real inventory; cancellation preserves account work; real sign-out navigation and retained-count notice. Fixture inventory and untouched spies do not prove deletion/authentication. |
| Same case: no association upload/transcription, selected record moves, account records excluded, forbidden reassignment/account-to-unassigned moves; `assertEmpty` helper's records and size ledger; other partitions unchanged; egress | No replacement claimed. Choice selection and cancellation are presentation checks only. | Every host-write, association/ownership refusal, IndexedDB record/ledger deletion and byte-for-byte unassigned/other-account metadata/audio assertion, plus no external egress. |
| `turn-journal-runtime.test.ts`, `journal live/replay`: collapsed disclosure/count, no expanded Steering heading, ≥44px; incoming journal preserves composer focus and idle stream/run state | Both journal stories assert collapsed state/count/no Steering heading, ≥44px disclosure, bounds and Enter expansion. | Live/replay hydration and receipt arrival preserve native composer focus and do not reopen stream/run state. |
| Same case: Steering before Content, recorded taint only, no generic steering revert; outward heading, irreversible scope, approved/declined receipts, no external-action revert | Both journal stories assert every listed heading/order/warning/receipt/no-action fact in the expanded actual consumer, with scoped axe. | Server attribution, governance receipts and irreversible semantics remain runtime/server proof. |
| Same case: ordinary reader awaited text, title focus, per-file revert, HTTP download bytes, document/zoom bounds, Escape preserves disclosure and restores trigger, egress | Both journal stories open the actual ordinary reader by Enter, await diff text, assert title focus, document ownership/theme, reader/document bounds, raw download link semantics, ≥44px per-file revert, dispatched action, Escape return and open disclosure. | Real HTTP 200 download and exact CRLF bytes; document 200% zoom; native focus/navigation integration; no external egress. |
| Same file, `steering skill review and existing per-file revert`: awaited title/diff, focus, recorded taint, zoom, Escape return, Revert/Undo receipts and exact skill bytes | Both journal stories traverse the steering reader and assert awaited diff, title focus, recorded taint, reader bounds, explicit per-file revert dispatch, Escape return and visible Undo affordance after fixture receipt. | Actual Revert/Undo operations, exact before/after skill bytes and receipt completion, 200% zoom and egress. Fixture callbacks do not execute a filesystem operation. |
| Same file, `shared conflict reader chooses retained versions, keeps both and Undo`: title focus, truthful conflict copy, observation selection/diff, explicit Keep both, receipts, selected/companion bytes, zoom, Undo content/removal, egress | Both journal stories traverse the conflict reader, assert focus/copy/bounds/axe, switch observations, assert the Other observed version selector and explicit ≥44px Keep both action, dispatch selected/other/expected observation identities, and show Undo after a fixture receipt. | Exact selected and companion file contents, actual resolution/Undo receipt and execution, companion removal, index updates, stale/conflict handling, native 200% zoom and no egress. |

The artifact `FilePanel` has its own map under
[Artifact consumer](#artifact-consumer).

The native helper and awaited-state assertions are part of this map even when
they are not standalone `expect` calls. Native hit/zoom/media, storage/auth,
HTTP/file bytes and operation execution are deliberately not approximated by
Storybook callback assertions. Central presentation coverage does not replace
these native proofs or change product/public interfaces.

## Artifact consumer

`Conversation/Artifact theme` mounts the composition of
`packages/ui-react/tests/fixtures/artifact-recovery-client.tsx`: the actual
`BrainMarkdown` file link, composer and `FilePanel`, bound to the UI store's
open state. It leaves out the connection gate and navigation chrome, which
keep their runtime owners. The document uses the same built consumer
stylesheet, viewport, media and cleanup as the account and journal fixtures.
The phone drawer and the desktop panes are both inline `<section>` elements
inside the story document, not portals. Each story asserts that the mounted
shape's root node is the document, that it sits inside the story canvas, and
that its computed `color-scheme` is the selected theme.

The real file store receives every metadata outcome through the root's request
seam and classifies it itself. A 500, a held request, a thrown network
`TypeError`, 403, 413, PDF metadata and a scratch 404 become the same store
states the runtime routes produce. Unexpected requests throw. pdf.js fetches
the PDF bytes natively. The `artifactParityRoute` browser command serves the
runtime fixture's one-page PDF for that exact same-origin raw path and aborts
everything else
(`artifactParityRoute`, `packages/ui-kit/tests/visual/artifact-parity-route.ts`).
The route is removed by the story cleanup and by a Vitest finalizer.

The stories mirror the two runtime families that multiply theme by width:
(`LayoutPhone`, `packages/ui-kit/stories/conversation/ArtifactTheme.stories.tsx`)
and `LayoutDesktop` match `artifact layout <theme> <width>`;
(`StatesPhone`, `packages/ui-kit/stories/conversation/ArtifactTheme.stories.tsx`)
and `StatesDesktop` match `artifact full state matrix <theme> <width>`. Both
Storybook projects run all four stories at 320/1280px, which gives the same
eight width/theme cells as the original runtime matrices. Every transient
state also gets the scoped WCAG A/AA check, including contrast. The unchanged
addon gate checks the final state.

| Runtime oracle (`artifact-recovery-runtime.test.ts`) | Central presentation oracle | Native boundary retained |
| --- | --- | --- |
| `artifact layout`: a 500 reached by focusing the link and pressing Enter; awaited title and settled load | `Layout*`: Enter on the focused actual file link; awaited `Couldn't open this file.` heading. | Native keyboard activation through Playwright, with the real server route and an authenticated session. |
| Same case: native title focus | `artifact title focus`; after Try again, `retry keeps title focus`. | Native focus after a native key press. |
| Same case: exactly one status | `exactly one artifact status`, with `artifact states are not alerts` and `retry only where supported`. | None beyond the native page. |
| Same case: document has no horizontal overflow | `artifact document bounds`, plus the `bounds` helper on the toolbar and the retry button. | The runtime page's own html/body rules. |
| Same case: `RETRY_44PX_TARGET` | `artifact retry target height`, plus `artifact retry target width`. | None beyond the native page. |
| Same case: `RETRY_EDGE_HIT_TESTS` | `artifact retry edge hit test` runs the runtime's exact oracle, `document.elementFromPoint` at each of the four edges. It is layout hit testing in the same Chromium, not simulated input. | Hit testing in the application page with its navigation chrome mounted. |
| Same case: `200PCT_ZOOM_NO_HORIZONTAL_OVERFLOW` and retry visible | Same CSS `zoom: 2` on the document element: `artifact 200% zoom has no horizontal overflow`, `artifact retry visible at 200% zoom`. The original zoom is restored in `finally`. | The application page's zoomed document with its own html/body rules. |
| Same case: Escape restores focus to the file link and closes the panel | `Escape returns to the file link`, `artifact panel closed`, no title left mounted. | Native Escape, opener focus in the application page, and the `__artifactFixture` open state. |
| Same case: no external egress (`outside`) | No replacement claimed. Unexpected requests throw in the seam and the route aborts them; this isolates the fixture and is not an egress oracle. | Every context-level egress assertion. |
| `artifact full state matrix`: held first load, awaited `Loading file` status | `States*`: held seam request; awaited `Loading file` label and status text; scoped axe, then `loading is a named group` ([#1884](https://github.com/schlessera/brain-kit/issues/1884)). | A held real HTTP route. |
| Same case: `REDUCED_MOTION_STATIC_LOADING` | `loading draws ghost lines`, `static reduced-motion loading`, `bounds` on the loading group. | None beyond the native page. |
| Same case: released load renders the 500 heading | Same released held request, then the awaited heading, neutral state checks and axe. | Real server 500. |
| Same case: offline, 403, 413, PDF, 404 opened through `__artifactFixture.open`, each with an awaited heading, one status, no alert, retry only for offline, document bounds | The same `openFile` call for each outcome, in the same order, with the same awaited heading and the same four checks. | Real `internetdisconnected` network abort, real server statuses and private error bodies, and auth on every request. |
| Same case: PDF success awaits a native canvas | Seam PDF metadata, then pdf.js paints the routed bytes: `PDF page painted`, `bounds` on the canvas. | The real raw route, its headers, and pdf.js against the server. |
| Same case: no false download outside PDF success | `<title>: no false download` for every non-PDF state. | None beyond the native page. |

The runtime now keeps 320px dark and 1280px light in both families, reducing
their executions from eight to four. The scenario bodies are unchanged, so
every native boundary in the map above still runs at both widths, including
keyboard activation, focus, hit tests, zoom, Escape, real routes and PDF
painting. The removed copies retain their presentation assertions in these
central cases, following the row-by-row map above:

| Removed runtime copy | Central story | Project |
| --- | --- | --- |
| `artifact layout light 320` | `Conversation/Artifact theme/LayoutPhone` | `storybook-light` |
| `artifact layout dark 1280` | `Conversation/Artifact theme/LayoutDesktop` | `storybook` |
| `artifact full state matrix light 320` | `Conversation/Artifact theme/StatesPhone` | `storybook-light` |
| `artifact full state matrix dark 1280` | `Conversation/Artifact theme/StatesDesktop` | `storybook` |

The other artifact runtime cases do not multiply by theme and are unchanged.
They cover the status cases, the single offline retry flight, auth expiry and
account change, secondary 404s, navigation, nested More, reopening after a
resize, the HTML route and SVG printing. Fixture metadata, the PDF route and
the retry counter prove presentation and dispatch only. They do not prove
routing, authorization, request races or egress.

## What this map does not prove

The stories do not prove reconnection, replay, DOM identity across recovery,
scroll preservation, persistence, authorization, upload ownership, session
association or server deadlines. Those guarantees keep their runtime tests
and independent oracles. A runtime matrix reduction must name the specific
assertions covered here and retain every unique runtime assertion. A new
consumer surface without a central case still needs its own rendering proof.

The native caret-at-cap assertion in
`packages/ui-kit/tests/visual/composer-caret.visual.tsx` remains necessary:
Storybook's testing-library events do not establish Chromium's native editing
scroll behavior. Native pointer hit targets, coarse/fine media and focus
behavior retain their pointer/browser projects. Component selection/input
assertions do not claim those boundaries.

Theme persistence, switching and first paint legitimately require application
proof. A theme-specific styling or contrast regression requires its reproducing
case. A consumer stylesheet boundary needs the actual consumer CSS, as above;
a kit-only render cannot stand in for it. The shadow fixtures cover descendant
`[data-theme]` selectors and inherited tokens; selectors requiring an actual
`html`/`body` ancestor inside the consumer document require an application
fixture, not an assumption that shadow isolation covers them. Reconnection, persistence or auth by
themselves do not justify running an otherwise identical scenario twice.

## Connection continuity runtime matrix

`packages/ui-react/tests/connection-continuity-runtime.test.ts` runs missed
progress, ten disconnect/reconnect cycles and native IME recovery at 320px in
dark and 1280px in light. Each family removes only its 320px light and 1280px
dark copies. The fixed themes keep both painted themes represented without
multiplying the independent phone-strip and desktop-pane recovery paths.

| Assertions in the removed copies | Coverage that remains |
| --- | --- |
| The selected theme paints; composer sizing, wrapping, editing, focus/selection, attachment rendering and send availability | The preview theme gate and `Conversation/Composer theme/Phone`, `Wide`, `Offline`, plus the composer sizing/action stories above, assert both themes with actual consumer styles. |
| Phone/desktop tracker and follow-up row geometry and interaction | `Conversation/Session theme/Phone`, `DesktopPane`, plus the `ComposerRow`, `SessionStrip` and `PendingFollowUps` stories above, assert both themes. Runtime still selects the actual application branch at both widths. |
| Composer/message geometry and scroll across recovery; textarea/message/image/pill identity; draft value, focus, alternating caret/selection and object URLs | Every `same` assertion remains in all three scenario families at both widths. Story geometry/editing checks do not replace recovery continuity. |
| Real browser offline events, listener/socket interruption, delayed history and queue reports, upload interruption/retry/completion, no unsolicited sends, retained drafts/trackers/follow-ups and ordered missed deltas | The original scenario bodies and native barriers remain at both widths, including all ten stress cycles and terminal replay/queue draining. |
| Native IME composition survives two outages and commits only when the user requests it | The original CDP composition/commit and host-saved draft assertions remain at both widths; Storybook input events are not an IME substitute. |

The three stale-history variants and the finite-animation readiness control
remain independently parameterized. This gives ten tests: six responsive
scenario cases, three stale-history cases and one readiness control. Cleanup,
negative observation windows and timing/deadline behavior are unchanged.

## Answer and journal coverage runtime cells

Two later families run 320px dark and 1280px light instead of all four
width/theme cells (#3329). The theme selector sets only `color-scheme`,
which picks one half of each `light-dark()` colour token. No geometry,
focus, key or settlement path in these surfaces branches on it. The removed
copies are 320px light and 1280px dark. Every assertion in them is also made
by the retained cell at the same width. Each theme still paints once in the
runtime, and two central consumer stories own the paint in both Storybook
projects.

(`Phone`, `packages/ui-kit/stories/conversation/AnswerTheme.stories.tsx`)
mounts the actual consumer `AskUserCard` with the built consumer stylesheet.
The kit's `Decisions/AskUserCard` stories cannot stand in for it, because their
meta disables the axe contrast rule for a known selected-option gap. The
journal stories now render configuration coverage as well
(`Phone`, `packages/ui-kit/stories/conversation/JournalTheme.stories.tsx`).

| Assertions in the removed copies | Coverage that remains |
| --- | --- |
| `answer-delivery-runtime.test.ts`, `1887: Other has explicit current-text Submit`: `OTHER_LAYOUT_USES_REAL_THEME` | Both themes: 320px dark and 1280px light in the runtime. `Conversation/Answer theme/Phone`, `Desktop`: `painted` and the Other field's computed `color-scheme`, in both projects. |
| Same case: one explicit Submit, blank text disabled, blank Enter sends nothing, draft kept across switching, keyboard reach, ≥44px Submit, no document overflow | The retained cell at each width. The story repeats aria-disabled, the ≥44px Submit and the field/Submit bounds, then runs scoped WCAG A/AA, contrast included, on the field and Submit. |
| Same case: touch tap at 320px, Space at 1280px, single settlement of the original request, one `ask_user_response` frame | The retained cell at each width. The story's Submit dispatch is a fixture callback only. |
| `turn-journal-runtime.test.ts`, `journal configuration coverage keeps small changes first and preserves inspection`: badge description, visible, outside truncation, not clipped; row order and counts; index group; Turn facts; ≥44px disclosure and search; complete, height-bounded inventory; filtering, announcement debounce, refetch retention and error | The retained cell at each width. `Conversation/Journal theme/Phone`, `Desktop` add badge visibility and truncation, the ≥44px coverage disclosure and search, the inventory count and bounds, and scoped WCAG A/AA on the journal with coverage open, in both projects. |
| Same case: no external egress | The retained cell at each width. No replacement claimed. |

Two mutations prove the story side. A light-only typed-text colour in
`AskOtherField` fails `Answer theme/Phone` and `Desktop` in `storybook-light`
on `color-contrast` (`input`). The same mutation leaves the kit
`Decisions/AskUserCard` stories green. A light-only inventory colour in
`JournalCoverage` fails `Journal theme/Phone` and `Desktop` in
`storybook-light` (`.font-mono > .break-all`). The journal stories without
coverage stay green. Both families keep the original scenario bodies, so the
settlement, frame, keyboard, touch, filter and refetch oracles above still run
at both widths.

## Replay assertion ownership

`connection-replay.layout.tsx` keeps native Chromium, built consumer CSS,
fault transport, painted frames and per-case disposal. Its suffix group uses
320px dark and 1280px light; its expanded-card group retains the full
finished/live × split-tool-run/split-text × width × theme matrix.

| Original oracle | Surviving owner |
| --- | --- |
| Thirty message nodes and a transcript scroll range greater than 500px | Both suffix widths, before the fault. |
| Zero transient removals, every original node connected, exact scrollTop, first visible message and composer top within one pixel, original composer focus | Both suffix widths, independently after disconnect, partial history and final history, with the original MutationObserver and painted frames. |
| No outgoing chat_message during recovery | Both suffix widths, through the final network-frame assertion. |
| Real tool header and input detail expanded before the fault | All sixteen expanded-card cells, including the finished summary's extra disclosure. |
| Original outer message, header and input detail stay connected; recovered text has its own chronological block; recovered tool precedes it and retained tool follows it; original composer focus | All sixteen expanded-card cells with all four distinct replay payloads. |
| Composer sizing, input and consumer stylesheet presentation | The existing Composer theme stories in both projects, as mapped above. Recovery itself remains native. |

The suffix geometry checks compare the recovered drawing to that case's own
baseline; they do not assert an absolute theme-specific message size. Both
responsive branches still execute with the actual consumer stylesheet. The
user path in (`MessageBubble`,
`packages/ui-react/src/components/chat/message-bubble.tsx`) uses
(`UserTurn`, `packages/ui-react/src/components/chat/transcript-turn.tsx`)
and the kit's user bubble. Its consumer padding, text wrapping and header
layout do not branch on theme; the consumer `.chat-message-body` rule likewise
uses unconditional content visibility and intrinsic sizing. The dark/light
token selectors select `color-scheme`, not dimensions. The existing
`Chrome/MessageBubble` stories keep the primitive's theme/accessibility proof;
they do **not** establish consumer transcript layout parity. No consumer
transcript assertion is transferred to a kit-only story.

The expanded tool input and finished-summary/live timeline have no equivalent
central consumer fixture. Their real disclosure interaction and shipped CSS
boundary justify retaining both themes here. Composer and session parity do
not cover them. This bounded reduction removes two suffix executions only;
it adds no central cases and changes no deliberate wait.

## Running and changing this coverage

Build the workspaces, then run both projects through the pinned runner. File
filters are repeatable and select the same files in both projects:

```sh
node scripts/visual.mjs --project=storybook --project=storybook-light \
  --filter=Composer.stories --filter=ComposerRow.stories \
  --filter=SessionStrip.stories --filter=PendingFollowUps.stories \
  --filter=ComposerTheme.stories --filter=SessionTheme.stories \
  --filter=AccountTheme.stories --filter=JournalTheme.stories \
  --filter=ArtifactTheme.stories \
  --filter=AnswerTheme.stories \
  --filter=InPrint.stories
```

The default runner still discovers every story in both themes. Focused runs do
not replace the complete selected hosted proof or visual/accessibility gates.
For a new parity assertion, seed a theme-only geometry or interaction defect,
observe the named browser assertion fail, restore it and record source,
command and failure in the PR. Compare source-matched baseline/final runs on
the same runtime/resources; report added central cost separately from savings
in runtime suites that later use this map.
