# @schlessera/brain-ui-react

The brain-kit chat UI as a React component library: chat surface with
streaming transcript and tool-call timeline, file browser, voice dictation,
share flows, zustand stores, and the WebSocket transport speaking the
`@schlessera/brain-ui-sdk` protocol.

The deployment shell owns the document: `index.html`, the mount point, the
Vite/PWA build, the service worker, and the theme entry. This package ships
prebuilt JS + `.d.ts` plus its styles in two forms.

`ConnectionGate` derives its message from the authenticated HTTP reachability
probe and live WebSocket facts. After three consecutive handshakes fail before
opening, it distinguishes a refused live connection from an unreachable
server; close code 4008 is shown specifically as the server connection limit.

## Cold offline capture

With `storagePrefix` and `localCapture: true`, `ConnectionGate` offers a
minimal local screen on an unreachable cold launch controlled by an installed
service worker. The host must precache the eager app shell and all capture
assets, as described in the SDK README. A first-ever uncached offline visit
cannot boot the app. Unsupported browsers keep the connection gate and its
local-capture limitation sentence.

This screen lists only unassigned recordings, with Play and Discard. Account
recordings remain locked and contribute only an aggregate size line. Newly
captured audio always goes to `unassigned`, even if connectivity returns or
another tab signs in. Nothing uploads, transcribes, assigns an account or opens
protected content automatically. The recovered-server banner waits for
Continue; Continue finishes any running capture before leaving. The re-auth
screen's Record without signing in action opens the same surface. Returning
from it still requires same-account reauthentication to restore protected work.

`LocalCaptureScreen` is also exported for shells composing their own gate. It
requires a provider root with durable local capture and partitions enabled;
its `reachable` prop controls the recovery banner and `onContinue` handles
explicit departure. It performs local storage/capture operations only; the
gate owns the connectivity probe. Recordings in this browser are not encrypted
against device access. Browser eviction, unavailable storage and cleared site
data can prevent recovery; durable-storage requests are never guarantees.

## Live turn status

The transcript uses StreamingAnswer while waiting for first content, a tool
approval or a retry. Initial status has two ghost lines which disappear when
any rich group arrives. Approval status names the pending tool with a static
dot; retry retains the runtime's wording. Elapsed ticks use this page's turn
start or matching host timing, and recovered shells without timing show none.
Only the phase changes announce. The existing composer owns the single Stop.

## Dictation

Dictation happens in the voice field (#3694), drawn with the kit's
`VoiceField`, `VoiceText`, `VoiceNotice` and `VoiceControlButton`. Tapping the
mic replaces the composer with the compact field. While the session is fetched
the field is grey, reads "Connecting" and "Not listening yet", and offers
**Cancel dictation**. If the browser asks for the microphone, its notice
replaces the field. Once the microphone is open the field turns amber and reads
"Listening", with the level meter, then goes flat when there has been no speech
for a moment, and reads "Finishing" while the last words arrive. Its label meta
names where the words go in every one of these states: "to Google Gemini",
"via Deepgram", "browser speech · audio goes to Google" in Chrome, or "browser
speech · sent by your browser" elsewhere. The ✓ (**Finish dictation**) ends
the take, and so does 30 seconds without speech. Escape cancels a take that is
not finishing. The field keeps one 84px height throughout.

What a take heard joins the draft as plain editable text, after anything
already typed, with the caret at its end. Nothing is sent until **Send**. While
the draft holds dictated words the mic reads **Dictate more** and adds the
next take after them, and the send is marked as dictated. A take that heard
nothing returns focus to the mic.

### Choosing the dictation service

Settings › Voice (under This brain, between Models and Accounts) holds the
brain-wide dictation default: one radio per service the host registered, saved
the moment it is picked, and **Clean up as I speak** (on by default) when the
chosen service declares SMART transcription. The pane reads
`GET /api/voice/providers` and writes `PUT /api/voice/dictation/settings`
against its revision; it never opens the microphone, requests a session or
calls a provider. Writes belong to the root, not to the pane: a choice picked
while an earlier save is still on its way is written even if Settings closes.
A confirmed save is shown at once and makes the discovery snapshot stale, so
the next take reads discovery again before it discloses anything. A save that
fails reverts and offers **Try again**; a save another device overtook says
"Changed on another device" and reloads the current value; a read that fails is
reported even over an older snapshot, which is never called current. The
controls are enabled only once the authenticated probe has named an account,
which it does only for the owner; anyone else sees the choice read-only before
trying, and the server still refuses them. With one service the pane shows it
without a choice; with none it says dictation isn't set up and the mic is
disabled with that explanation (recording on the device is unaffected). A
saved service the host no longer registers is shown as a dashed "Saved choice
· not available" row and blocks dictation until another is picked; nothing
falls back.

The mic is named for the next take's service ("Dictate · Deepgram"), as its
accessible name and pointer tooltip. The first take to a service on a device
shows where its audio goes, with **Cancel** and **Start dictation**, before any
session request or microphone access. The acknowledgement is stored on the
device per account, keyed by the service and its destination text; storage that
fails asks again. A take sends the service it disclosed and refuses a session
for any other; a default saved during a take applies to the next one. The
acknowledgement is a notice above the composer: "Your words are sent to …
to be written down.", then what happens to the audio. For Google Gemini that
is "The audio isn't kept."; for any other service the app can't verify
retention, so it says the service's own policy applies ("Deepgram's
retention policy applies.", or for browser speech "Your browser's speech
service policy applies."). Initial focus is on **Start dictation**; Cancel and Escape return focus to the mic. With no service to send
to, a notice says so and offers **Open Settings**. Saved recordings are confirmed
for the effective service when it can transcribe them; otherwise the tray
offers an unsaved, per-recording choice among the services that can. Each new
confirmation is resolved from the root's current discovery and keeps that
target until it uploads; the upload names it (`Speech-Provider`). When the host
answers that the service is gone, the tray reads discovery again and the next
upload needs a new confirmation. Labels and destinations the server sends win;
built-ins registered without them fall back to client-side names.

When a provider ends dictation with an error, or dictation cannot start, a
notice above the composer explains it. A refused microphone reads "Microphone
is blocked" with **OK**. Any other failure reads "Dictation stopped" and quotes
the words the take kept, which are already in the draft, with **Dismiss** and
**Try again**. Its safe copy never carries provider text. Typing and session
changes keep it; a new take or a send clears it. It is announced once politely,
never takes focus, and offers no automatic restart. Distinct local microphone
notices remain visible afterward.

### Choosing the live-conversation service

The Live service group of Settings › Voice, below Dictation, holds the
brain-wide default live-conversation service (#3616). It lists the services
the host registered, from the connection's `server_hello`, and reads and
writes `GET`/`PUT /api/settings/voice` against its revision; a pick saves at
once. Rows are marked "saved default", "host default" (while nothing is saved)
and "in use now"; a saved default the host no longer registers is a dashed
"saved default · not available" row that cannot be chosen. With one service the
group is a read-only row; with none it says live conversation isn't set up.
Only the owner can change it: the route refuses anyone else, and the group then
says so. A save applies from the next Start and never retargets a running
conversation; opening or saving the group opens no provider, no microphone and
reads no history. A save another device overtook says "Changed on another
device. Showing the latest." and reloads; a failed save reverts and offers
**Try again**.

Before Start, the conversation client exposes the pick through
`chooseService(providerId | null)`, which applies to that Start only and is
never saved, and `conversationProfile` is the service Start would disclose and
open: the pick, else the effective service, else `null` when a pick is required.
The Start card draws that pick as its Service row (below).

### Live-conversation personas

The Persona group in Settings › Voice lists the built-in **Standard** persona
and the personas you add, each a Markdown file at `_voice/personas/<id>.md` in
your brain. A persona has a name, one voice per live service (or that
service's default) and **How it speaks**, plain-text instructions about tone,
brevity and manner. Picking a radio saves the brain-wide selection at once.
**+ New persona** and each row's **⋯** menu (Edit, Rename, Duplicate, Delete;
desktop also shows **Edit**) open the editor in the pane. The editor counts the
instructions in exact UTF-8 bytes per service: GPT-Live accepts 2,000 and Gemini
Live 6,000, so a persona can be fine for one service and too long for the other.
Nothing is ever truncated; Start refuses instead. A save that another device
overtook keeps your text and offers **Show the newer version**; leaving with
unsaved edits asks first. Deleting the selected persona moves the selection to
Standard. Files that cannot be used are listed with the reason and cannot be
selected.

Edits, selection and delete apply from the next Start. A running conversation,
including its reconnects, keeps the persona it started with. The connection
client's state carries `livePersona`, the selected persona as the host resolves
it per service (voice, default or stale voice, over-limit), and Start echoes
its `personaRef`. A persona shapes speech only; it cannot change what brain may
do, see or approve. The pane never opens the microphone or a provider.

### The Start card

Entering live conversation opens the kit `StartCard` in place of the composer
(#3698), with focus on its Start. Its first line names the service Start would
open; **What's shared** lists the full disclosure: the service's own words and
destinations, the host relay, the agent backend, task and retention notes and
history coverage. The Service row shows **Change** only when two or more
services are usable; each press moves to the next one for this conversation
only and never saves the default. When the saved service is unavailable, the
row asks to **Choose** a service and Start stays unavailable until one is
picked; the host default is never substituted. The persona list preselects the
saved persona, and picking one also saves it as the default.

One notice above Start says what changes it: a persona with no voice on this
service names the default voice it will use; a saved voice the service no
longer offers blocks Start until **Use the default voice this time**; persona
instructions over the service's byte cap block Start (**Edit persona** opens
Settings › Voice, or change the service); a persona file that can't be used
offers **Use Standard this time**. Those one-time choices go into the Start's
`personaRef` and are not saved. Change, a persona pick and every notice
action open no microphone, read no history and contact no provider; Start is
the only way out that does, and it sends exactly the service, persona and
voice the card shows. × or Escape leaves. A refused Start is drawn as the
stopped notice, whose **Start again** reopens the card.

### Recording on the device

Set `localCapture: true` and a stable `storagePrefix` on a persistent root to
use its durable `root.recordings` store. Recording remains opt-in. `start()`
checks the origin's audio budget and acquires the single recording tab lock
before asking for microphone permission. Each chunk and its saved boundary
commit together; events report only committed `savedThroughMs`. The store
holds service-worker update reloads until capture and finalization finish.

Pending audio has no age expiry and is never evicted to make room. The store
limits each recording to ten minutes of actual WebM/Opus audio and all partitions
together to 100 MiB, with the browser's estimated headroom as a tighter budget.
A separate eleven-minute monotonic wall backstop retains interrupted audio;
a suspended browser applies overdue checks on resume. Unsupported formats,
including Safari audio/mp4, retain conservative wall-time accounting. A failed write
stops capture and keeps the committed prefix. Encoded chunks are never sliced
to fit a limit: playback uses the contiguous chunks that committed.

Account audio is accessible only while the matching `accountKey` is held;
locked audio still counts toward the cap. New captures without an account are
`unassigned`, and `assign(id)` requires an explicit choice by the caller.
Partitioning is an app boundary, not protection against someone with access
to the device. `stop("auth")` stops capture, accepts at most the in-flight
write, and retains the originating partition.

`ConnectionGate` stops capture on a 401 or a 1008 close, commits the work
snapshot, then unmounts protected views and drops their account payloads. A
failed snapshot is reported on the re-auth screen. Signing in as the same
account confirms the account key on the existing authenticated probe and
restores text, images, uploaded track references, selection, focus and the
transcript anchor without reloading. An unfinished IME composition is not
recoverable. A different account, or a missing snapshot, reloads; other
accounts' recordings remain locked, with only their aggregate size shown.
The account key is retained only through the ordered stop and snapshot, then
cleared after unmount. Transport loss keeps the views and capture running.
Service-worker takeover stays held through this auth transition.

After an explicit successful sign-in, unassigned recordings are offered once
in “Drafts recorded before you signed in”. Nothing is selected initially.
“Not now” keeps every recording; the tray’s “Add to my account…” reopens the
choice. Each selected recording moves independently into the current account,
without upload. Account recordings cannot move to another partition.

Sign-out warns about the account’s retained recordings, unaccepted transcripts,
unsent drafts and other local review work. “Keep working” has initial focus.
The warning includes unsaved work in other account tabs. If the displayed loss
expands before confirmation, it refreshes and asks for renewed consent; a larger
unassigned inventory returns its separate deletion option to unticked.
It clears the signed-in account’s whole device partition before logout;
other accounts remain locked and untouched. Unassigned recordings are kept
unless “Also delete” is checked. The next screen reports the retained count
and any clearing or logout failure, including a boot whose server session remains active.
Storage failure never prevents attempting sign-out. Confirmed sign-out fences old
account writers across tabs; those tabs stop capture and do not save a new
auth-expiry snapshot. The fence and deletion share an IndexedDB transaction.
Only an explicit successful sign-in admits a new writer generation.

Call `recover(partition)` on a readable partition after launch. If capacity
prevents a repair write, the store still returns and plays the committed
prefix, and retries the durable classification on later recovery. It never opens
the microphone: live indexes and partial audio become interrupted recordings,
using the last contiguous committed end. An index with no playable chunks
adds a durable removed-by-browser notice until `dismissRemoved(partition)`.
If both index and chunks disappear, the browser leaves nothing detectable.
Durable-storage requests and capacity estimates are not guarantees.
`playback(partition, id)` returns a Blob URL and its `revoke()` cleanup;
`discard(partition, id)` deletes that recording and its chunks. Playback URLs are revoked on discard, association, auth loss and disposal.
Recording, playback and recovery perform no upload or transcription.

The composer shows a local recording sheet with the microphone level, timer,
remaining cap and Stop/Discard controls. Saved recordings appear in a collapsed
“On this device” tray; expansion preserves the transcript's reading position.
Confirmed capture discard retains the capture identity through automatic stops
and reports success only after that recording has been deleted.
The tray reads only the held account and the unassigned partition. It offers
playback and confirmed discard, and says when saved-audio transcription is
unavailable. Nothing in these actions sends audio or a chat message.

`RecordingsTray` and `LocalRecordingSheet` are exported for other root-scoped
views. A ready transcript is editable and each input is committed locally.
Collapsing the tray preserves pending or failed corrections and their warning.
Playback does not clear a transcript-save warning; it clears only after the
correction commits or the recording is explicitly discarded. A stale Add for
a recording removed in another tab reports that it is no longer available.
A clean editor follows edits from other tabs; Add refuses a stored revision
that differs from the text the user reviewed.
Add to draft appends after a newline and commits through the account's local
work snapshot before marking the recording accepted or deleting its audio and
transcript. A hash-bound finalized receipt makes a retry safe after a failed
cleanup or reload; a failed draft write retains the recording. A provisional
receipt cannot authorize cleanup after restart when its target owner is unknown.
Finalization co-commits the resolved draft owner and aborts the native transaction
if that identity changes while the transaction is open. Tabs sharing a
storage prefix serialize changed draft writes and refuse stale replacements
before they can overwrite accepted text, including different ids claiming the
same session. Conflicting stored drafts that restoration does not adopt remain durable.
Acceptance follows a draft identity’s current session ownership and commits
any redirected target before audio cleanup. Unaccepted
transcripts hold service-worker reloads even after the tray unmounts. A surviving
transcript remains reviewable if the browser removes its audio. Acceptance stays
device-local even when host draft autosave is available; a subsequent user edit
or explicit Send resumes the ordinary draft workflow.


A root created with `localCapture: { sink }` also records without the host.
While the host is unreachable the mic becomes "Record on this device": a tap
opens the microphone and records with MediaRecorder into the sink, chunk by
chunk, with no network request. The draft stays editable, and the mic stops
the recording ("Stop and save"). A recording stays one when the host returns,
and a dictation never becomes one. A refused microphone and a browser that
cannot record on the device (`detectLocalCaptureSupport`) each say so in place
of the capture panel; the latter draws no mic. Without the option the mic
dictates online and offline exactly as before. The engine is also exported:
`startLocalCapture({ sink })` returns a capture whose `stop(reason)` resolves
once the final chunk was handed over and the microphone released. A recorder
that does not report it stopped within 3 seconds is not waited for longer: the
microphone is released anyway, any chunk it delivers later is not kept, and
the capture resolves with `interrupted` instead of the reason it was given.

## Track files

The composer accepts validated GPX, KML and supported GeoJSON alongside images
and text. A `.json` must contain supported GeoJSON; ordinary files receive an
inline refusal. Each track chip shows upload, reading, waiting, failure or ready
state, with Retry/Remove controls. Sending while files are pending holds the
editable draft; all must validate before a single message is sent. Failed files
keep the draft, and an acknowledgement removes only that message's files.

Sent tracks use the kit's static `AttachmentRow`: the original incoming name,
format, known byte count and `sent`, plus a differing staged name and any
no-line waypoint note. Live and replayed messages use the same mapping. These
rows offer no open or playback action. Image attachments retain their live
80px zoomable thumbnails and count-only history chip.

System shares remain under review until **Add to brain** is tapped. Their
original text and files are committed to the authenticated account’s device-local
partition before review admission; reload and same-account authentication restore
them. A native browser lock gives one tab ownership and releases automatically
when that tab closes. Other accounts cannot recover them. The existing stash TTL
and intake size caps still apply. Explicit sign-out includes these originals in
the deletion warning and clears them with the account’s other local work.
Consumers of the same root share ownership. Leaving the last review view drops
its memory without deleting the original, allowing another tab or a later view
to recover it. Multiple previously confirmed shares resume one at a time.
Dismiss cancels an in-flight upload and commits deletion of the retained original. A previously confirmed share may resume when the
connection returns, including after reload or same-account authentication; a share
the reader has not confirmed never starts itself. A complete successful server
intake response transfers ownership to the server’s durable Queue before chat
starts. A failed, missing or partial response keeps the local original. Browser
or storage failures report that the original is kept rather than deleting it.
Generic share intake still retains ordinary originals without track labeling.

`show_block`'s `track` kind names only a staged `source.path`. The server parses
the original and provides canonical summary/geometry. File timestamps never
prove travel. Drawing retains every usable point and separate gaps; unsupported
projections retain the full text, waypoints and original. PNG/PDF sharing resolves
the original and background before producing scriptless markup.

## React compatibility

The `react` and `react-dom` peer range remains `>=18`: React 18 and the current
React release are both covered by the packaging smoke test. It installs the
packed package with matching `@types/react` and `@types/react-dom`, imports the
entry point, and typechecks the emitted `.d.ts` against React 18's types.

## Usage

```tsx
import {
  configureBrainUi,
  AppErrorBoundary,
  ConnectionGate,
  AppShell,
  ChatPage,
  GraphPage,
  ActivityPage,
  useHashRoutes,
  useUIStore,
} from "@schlessera/brain-ui-react";

configureBrainUi({ appName: "Brain UI" }); // optional; defaults shown

export function App() {
  useHashRoutes();
  const activeView = useUIStore((state) => state.activeView);

  return (
    <AppErrorBoundary>
      <ConnectionGate>
        <AppShell>
          {/* Keep chat mounted so an in-flight turn survives a view switch.
              `display: contents` rather than a plain wrapper: ChatPage is a
              flex child of AppShell and its `flex-1` needs to reach the shell's
              flex container, or the chat loses its viewport-filling layout and
              bounded scrolling. */}
          <div style={{ display: activeView === "chat" ? "contents" : "none" }}>
            <ChatPage />
          </div>
          {activeView === "graph" && <GraphPage />}
          {activeView === "activity" && <ActivityPage />}
        </AppShell>
      </ConnectionGate>
    </AppErrorBoundary>
  );
}
```

## Error boundaries

A render error never blanks the whole app.

- `AppShell` puts a boundary inside its `<main>`. A page that throws is
  replaced by a screen offering Try again, Go to Chat and Copy details, while
  the rail, the tab bar and dialogs keep working. A second failure after a
  retry offers Reload app instead.
- A lazy chunk that a redeploy has replaced is told apart from an ordinary
  error. The app reloads by itself when that is safe: it is online, nothing
  unsent is held (the same guard as the service-worker update), and it has not
  reloaded for this reason in the last two minutes. Otherwise the screen waits
  for a tap.
- `AppErrorBoundary` is the outermost layer, and the shell supplies it. Wrap
  everything in it, providers included. Its screen reads no context and uses
  no kit component, so it still renders when a provider or the kit stylesheet
  is what failed.
- Tool-call rows have their own boundaries: a renderer that throws falls back
  to the generic view for that call only.

## Shell hooks

`useHashRoutes()` owns the generic client routes: `#/files/<path>` opens the
file panel, `#/graph` and `#/activity` select their full-screen views, activity
deep links keep their suffix, and `#/settings/storage` opens Storage after a
current owner-authorized guidance read. Settings leave guards still apply; closing
Storage clears its deep link. Store-driven view changes use
`history.replaceState` rather than adding browser-history entries.

`useServiceWorkerUpdates({ isBusy })` registers `/service-worker.js` and
reloads after an update takes control. It never reloads for a first install,
and an update takeover that happens while `isBusy` is true waits for the
transition back to idle. Non-empty text fields are treated as busy by default;
`hasUnsentText` can override that DOM probe. A Vite shell can preserve its
development gate with `enabled: import.meta.env.PROD`.

## Configuration

`configureBrainUi()` is this package's only configuration entry, and it must
run before the first render. Nothing in here reads the ambient environment —
no `import.meta.env`, no bundler globals — so the package works the same under
Vite, webpack, Next.js or a plain bundle. The shell reads whatever it likes and
passes values in.

| Field | Default | What it does |
| --- | --- | --- |
| `appName` | `"Brain UI"` | Product name on the login screen and connection status |
| `assistantName` | `"Brain"` | Name the assistant speaks as in the transcript |
| `shareTitle` | `"Shared from Brain"` | Default title for shared artifacts |
| `composerPlaceholder` | `"Ask your brain anything..."` | Composer placeholder |
| `backendUrl` | `""` (same-origin) | Origin of the API/WebSocket backend, for a split topology |
| `devTools` | `false` | Install the `window.__chatStore` / `window.__graphStore` fixture-injection handles |
| `pdfWorkerUrl` | `""` (main thread) | URL of pdf.js's worker script, for the file viewer's PDF preview |

Same-origin is the default topology: the server serves the built client and the
API/WS from one origin, so nothing needs configuring. Set `backendUrl` only when
the client and backend live on different origins — a Vite shell would pass
`import.meta.env.VITE_BACKEND_URL`, but that read belongs in the shell, not here.

The file viewer draws PDFs with pdf.js, which parses them in a worker. Only
the shell's bundler knows where that script ends up, so the shell passes its
URL. With Vite:

```ts
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

configureBrainUi({ pdfWorkerUrl });
```

Import it from the `pdfjs-dist` version this package depends on. Without a URL,
or with one that does not start a worker of that version, PDFs are parsed on the
main thread instead. They still open, but a heavy document can stall the page
while it loads.

Because configuration arrives at boot rather than at import, the API base is a
function: use `apiBase()`, not a constant.

Retained file references use the existing Files viewer. Temporary loading
failures offer manual **Try again**; reconnecting does not retry automatically.
Only confirmed missing scratch files become expired references. Access errors
do not reveal backend details, and signing in requires manually reopening a
file. PDF, image and HTML preview failures are checked before a missing file
is described as expired or an unsupported preview offers a download.

## Styles

Two ways to get the CSS, pick one:

- **Tailwind v4 build (recommended):** import the source theme and let your
  build scan the package's components for the utilities they use:

  ```css
  @import "tailwindcss";
  @import "@schlessera/brain-ui-react/theme.css";
  @source "../node_modules/@schlessera/brain-ui-react/src";
  ```

  `theme.css` imports the kit's `tokens.css` itself (not the kit's
  `theme.css`, which carries the kit's own `@theme` scales and would redefine
  `p-2`), so the `--bk-*` values the kit components inside this package read
  arrive with it. Importing `@schlessera/brain-ui-kit/tokens.css` a second
  time is harmless.

- **No Tailwind:** import the precompiled stylesheet, which already includes
  the kit's tokens:

  ```ts
  import "@schlessera/brain-ui-react/styles.css";
  ```

### Theme

The app is dark by default. Settings carries a three-way toggle (system /
paper / dark), stored per root under `brain-theme`, and `AppShell` writes it to
`<html data-theme>`; the kit's tokens switch on that attribute. Because the
attribute is applied in an effect, a host that wants a stored non-default
preference to paint correctly on the very first frame adds one inline line to
its HTML before the stylesheet:

```html
<script>document.documentElement.dataset.theme = localStorage.getItem("brain-theme") || "dark";</script>
```

The app types no colour of its own. Every utility colour `theme.css`
declares (`bg-surface`, `text-foreground`, `border-border`, …) is one of the
kit's `--bk-*` tokens, declared `@theme inline`, so the same attribute
switches the shell and the kit components inside it. Accents come in two
names, as the kit names them: `primary`, `accent` and `destructive` are the
inks — for text, borders and rings, dark on paper — and `primary-fill`,
`accent-fill` and `destructive-fill` are the fills, the same colour in both
themes, for backgrounds solid or with an alpha, with `primary-foreground` as
the ink that sits on a fill, and `primary-mark` / `accent-mark` /
`destructive-mark` for a status dot, which the kit darkens on paper because
a fill that small falls under 3:1. A host that styles its own elements with these
utilities follows the same split; `bg-primary` is the ink and reads as brown
on paper.

## Multi-session state

`useChatStore` keeps a transcript buffer **per session** plus a draft buffer
for a not-yet-named conversation; frames from background sessions accumulate
in their own buffers while another session is in view. `activeChat(state)`
selects the buffer in view; `anyStreaming(state)` is the "something is
running" signal (used e.g. to defer service-worker update reloads).

Pending tool approvals open at their full detail height so the controls stay
still during a touch. Ordinary tool details retain their expansion animation;
reduced-motion preferences make those transitions immediate.

If a permission decision cannot be sent, Chat (including its subagent view)
and Actions leave the request pending. Actions prints no accepted decision or
policy-write receipt for a refused send. Reconnect restores the host's pending
request after history; it never replays the refused decision. Review the card
and choose again explicitly once connected.

## Hygiene review in Actions

The `needs you` lens and the palette's Run group offer **Start hygiene review**.
The server chooses one durable finding at a time; Pause, Resume, reload and
reconnect preserve its identity and review position. Desktop uses a compact
list card and a full detail pane. Broken links offer the server's repair choices;
required fields use typed inputs with server-validated previews. Other findings
open the file for a manual edit and an honest recheck.

Apply displays the exact change before submitting its stored option. Stale,
refused and failed post-check outcomes retain the card. Refresh finding invokes
the server's `refresh` operation; Undo requires a separately confirmed inverse
preview. Later and Dismiss confirm durable dispositions without claiming a
repair. Confirmed dispositions hand focus to the next title or Review complete;
typing and failed outcomes leave focus where it is. During next-item selection,
connected clients refresh the REST review until the server returns the next card
or completion, including when final selection finishes after the Action delta.
The existing inbox mirror and stream own badges, receipts and decisions in flight.
Successful intermediate hygiene updates keep the local decision in flight until
its confirmed lifecycle transition, preserving receipt attribution. A failed
check unlocks controls without a success receipt; an ambiguous winning option
remains unattributed.

Actions-limit retirement shows a neutral explanation above Needs you: the finding
was set aside without fixing, dismissing or snoozing it. Resume explicitly asks
the server to bring it back. If this device's response names a new retirement
receipt, the panel turns gold with guidance to make room; reload returns to the
neutral explanation. Successful server-confirmed Resume hands focus to the
finding title without interrupting typing. Retired title/path metadata is shown
only while held in the inbox mirror, and the panel exposes no operational IDs
or cap number. The matching generic dropped row stays hidden in Needs you;
its stored receipt and Done notes remain unchanged.

## Store hooks

The exported store hooks are what a shell reads and calls, typed against a
minimal view of each store rather than its full state:

| Hook | View | Fields |
| --- | --- | --- |
| `useChatStore` | `ChatShellState` | `buffers`, `draft`, `activeSessionId` (what `activeChat` and `anyStreaming` read) |
| `useVoiceStore` | `VoiceShellState` | `mode`, `connecting`, `draining`, `reviewText` (dictated words not yet in a draft; a mounted composer moves them in at once) |
| `useShareStore` | `ShareShellState` | `queue`, `busy` (what `hasPendingShare` reads) |
| `useUIStore` | `UIShellState` | `activeView`, `setActiveView`, `setFilePanelOpen` |
| `useFileStore` | `FileShellState` | `openFile`, `openDir` |

Each hook is a `ShellStoreHook<View>`: call it with a selector inside React,
or use its `getState()` and `subscribe()` statics outside React, for example
in a service-worker reload guard:

```ts
const isBusy = () => {
  const voice = useVoiceStore.getState();
  return anyStreaming(useChatStore.getState())
    || voice.mode !== "idle" || voice.connecting || voice.draining
    || hasPendingShare(useShareStore.getState())
    || hasUnsentText();
};
```

The full store state shapes are internal and may change in any release.

## UI roots

`createBrainUiRoot({ config, storagePrefix, storage, request, api })` constructs
independent stores, API access, renderer/ASR registries and a connection without
opening a socket. Pass it to `<BrainUiProvider root={root}>`. Store selector
hooks resolve the nearest provider; imperative code uses `root.connection`.
`root.stores` carries the full store state and is internal. `useBrainApi()` and `useBrainConfig()` expose its services.

A provider without a `root` owns a new root and disposes it on unmount. An
explicit root belongs to the caller, which must call `root.dispose()` when
finished. `useWebSocket()` acquires a connection lease: multiple consumers of
the same root share one socket until the last consumer unmounts.

Use a stable, distinct `storagePrefix` to restore an embedder's session,
provider choice and frontmatter preference. Omission generates an ephemeral
namespace; `storage: null` disables persistence. Outside a provider, hooks use
the default application root and its existing storage keys. Hook statics such
as `useChatStore.getState()` always address that default root; internal code
must use explicit roots, enforced by `check-root-stores.ts`.

Component requests, media URLs and branding follow the provider's root.
Browser resources remain shared: cookies, native credential/share UI, the
share-target stash and service-worker push subscriptions. Native media loading
uses backend URLs and browser credentials rather than the injected transport.
Separate roots do not establish a browser security boundary. One root serves
all agent backends on the same brain server; separate roots are only needed
for distinct application instances.

### Health and sync helpers

`root.api` and the exported `createBrainApi()` share the configured request
transport. `health()` returns `{ status, uptime, timestamp }`. Its former
`version: string` declaration is removed as an approved breaking correction:
the public route never returned that field. For software identity, request
authenticated `status()` explicitly instead of reading `health().version`.

`brainSync()` consumes the SSE response and resolves its terminal result as
`{ success, message }`; `success: false` is a completed unsuccessful sync.
A missing/malformed terminal event or lost stream rejects as incomplete.
Non-2xx responses retain `ApiRequestError`. No POST retry or stream resumption
is automatic; disconnect does not cancel the server job or release its
repository reservation before the child exits.

## Registries

Tool renderers and ASR clients register synchronously on first render into the
current root's registries. Imports are inert. Repeated registration is safe;
resetting one root's registry leaves other roots untouched. This is build-time
composition, with no runtime plugin loading.

The chat UI's own tools render from their SDK contracts through
`bind(contract, Component)`: `get_current_location` as a map card,
`request_image_mask` as a receipt, and `show_block` as one of the kit's answer
blocks (comparison table, stat tiles, trend chart, data table, bar list,
receipt, step list, timeline, schedule, quote card, contact card, supporting
files, and a map
of places that fetches each frame's geometry from `/geo/coastline` and always
lists every place). A block is
part of the answer, so the transcript draws it inline where the model called
it rather than inside the tool timeline; a call whose result does not parse
stays in the timeline with the result's own words.

The `files` variant lists 1–20 supporting local notes with optional plain-text
reasons. Both backends use the same data-only contract, and replay keeps the
list in place. RelatedFiles clears sample metadata and opens permitted paths
through the current root's file viewer. Unsafe paths remain readable without
controls; unavailable notes use the existing file error. PNG and PDF exports
retain paths and reasons as static text. The classifier does not infer file
citations or reasons.

The same `BlockCard` draws the blocks a host classifies out of the model's
markdown (`message_blocks`, rev 4): `MarkdownContent` cuts a text part at
each block's span and renders the kit block between the markdown pieces. A
message without blocks renders exactly as before, and a span that does not
fit the text is ignored.

Search uses the kit's `SearchResultCard`, including every highlighted snippet
segment and the retrieval score when the result supplies one. Agent
`brain_search` results use the same cards: core MCP JSON on Claude and the
existing formatted list on pi. Pi does not supply scores. Invalid, ambiguous
or clipped tool output keeps its readable text fallback. Opening a result
uses the current UI root's file viewer; unsafe paths have no open action.

## Versioning

Versions in lockstep with all `@schlessera/brain-*` packages.

### Quick capture recovery

The Add panel shows the saved path and whether indexing completed. If indexing
failed, it keeps the saved confirmation visible and offers **Retry indexing**.
That action updates the index without creating or appending the note again.
Older servers that omit the indexing outcome are shown as unconfirmed.

## Software identity in stats

`/stats` includes a Software receipt. Client release is read from the
`brain-ui-react` package bundled into the page; server release comes from the
running `brain-ui-server` package via authenticated `/api/status`. Neither is
looked up in the registry. They describe these two packages, not an inventory
of every installed module.

The shell may pass `sourceCommit` to `configureBrainUi` or the root's `config`.
Bake this application revision into the client bundle at build time; never
fetch it from the server. Use the same application revision as the server's
`SOURCE_COMMIT` when both are built from the same application checkout. Package
versions and application revisions identify different things. Without a build
revision (or with `dev`), the receipt says the build match is unverified even
when package releases match. A difference is diagnostic, not a claim of
protocol incompatibility.

The stats shortcuts work without a WebSocket connection when no turn is
streaming. Local identity appears immediately; failed server requests leave
it visible. Full revision strings wrap and can be selected for a report.

Inline `graph` answer blocks use GraphView with deterministic client layout
and only supplied edges. A complete textual node/edge list provides the
accessible equivalent; accepted local file paths open the current root's
viewer. Replay and static exports retain all nodes and edges, with no file
controls in static output and no lookup needed to draw a graph.


Markdown fences compose the kit `CodeBlock` with a permanent 44px head Copy
control. Copy uses source text rather than linkified DOM text. The lazy
highlighter soft-fails to the same plain source; its chat-only token theme
works in dark and paper. Mermaid uses the built-in content-renderer pack for fences and `.mmd` / `.mermaid` files. Browser printing and shared PNG/PDF output use white print tokens; screen diagrams retain the light and dark palettes. Long lines
wrap for narrow transcripts, and exports retain the original fence content.
The Storybook `Conversation/Code fence theme` preview uses the actual consumer
renderer and shipped CSS within an isolated shadow root.


Retained Activity run details draw `LaneChart` from recorded child intervals
on one shared elapsed-time axis. A valid approval boundary alone creates
hatching, and only spans still recorded as active in an active run get an open
tail. Completed spans require a recorded end; invalid or missing timestamps
are disclosed. A complete textual interval list preserves names and outcomes,
and the existing expandable trace remains available. No model-authored runtime
state or timing telemetry is introduced.


Activity run detail uses `AgentOrbit` for two or more retained subagents.
Recorded types, pending approvals and terminal outcomes determine its state
rings; no progress is estimated. Phone containers draw marks and keep named
44px drill-in controls in the full span list. Labelled pills open the existing
subagent view over chat, selecting the recorded session when one is present;
overflow scrolls to the complete list. Unavailable, pruned, empty and single-agent
runs draw no overview or sample content.

Pending tool permissions in the main timeline and subagent drill-in use the
same kit ApprovalCard adapter. Original request identities, inputs, risks and
command effects are preserved. Remembered grants remain eligibility-gated;
restored closed requests remain read-only. Decisions use the current shared
request state, so a duplicate view cannot send another reply, and keyboard
focus moves to a different pending request or the composer.

## Maintenance graph tasks

The Maintenance graph shows separate disclosures for Orphans, Unreachable
from root, Broken links, and Stale notes. Each category starts collapsed;
expand its heading to inspect its findings. Categories expand independently,
and their choices last while the view is mounted, including data refreshes
and filter changes. Selecting a graph node does not expand a category or
scroll hidden rows; an expanded category follows the selected node.
Broken-link rows open the source note.

## Knowledge graph availability

When the server cannot load its optional core peer, every graph mode shows
“Graph unavailable on this server” with the host installation guidance. Mode
navigation stays enabled; scene forms and selected-node details stay hidden,
as they do when the server predates the graph API. A failed metadata capability
check starts no scene request. After repairing and restarting the server,
leave the graph view and return to refresh its metadata.

This capability failure is distinct from an old or uncomputed index. See
[the server installation guidance](../ui-server/README.md#installing-core-for-the-graph-and-voice-vocabulary)
for the required core package.

## Discovery placement

Discovery uses exact outgoing-hop bands with deterministic lanes and branch
wedges informed by directed link predecessors. Nearby marks do not establish a
direct link or shared parent; cross-branch edges can still be drawn. The
placement disclosure explains missing scene predecessors and the active colour
legend. Every visible note remains accessible through zoom and the hop-grouped,
degree-ranked node list, including notes in the missing-predecessor wedge.

Identical scene data retains coordinates under input reorder, refetch, resize
and presentation changes. Changed data can repack any branch inside its hop
band; Discovery cuts to those positions and preserves the camera and selected
node identity. A selected survivor receives a brief `Layout updated` notice.
Changing root or depth resets the scene.

Select a real note and choose **Expand** to reveal its outgoing targets from the
original root's graph. Hop labels keep that root's distances. Counts come from
the fetched response, never from degree estimates. Expansion uses the existing
maximum of eight hops and server node/edge limits. A limited or stale response
cannot establish that all links are shown; the note card explains that state.
At eight hops, earlier and same-hop targets can still be revealed.

Applied expansions animate surviving marks for 200 ms and fade in new ones;
reduced motion cuts directly to their final positions. The status announces
distinct notes added once. Failed or superseded requests do not announce success.
**Reset expanded** restores the selected base depth and clears expansion choices;
it retains a selected base note, otherwise returns focus to the node list.

Sync rebuilds retained expansion paths from fresh bounded evidence. Missing
paths in shallow, limited or stale data remain unresolved. Only complete fresh
eight-hop evidence can establish that a path is outside the supported graph;
it does not establish deletion. A failed rebuild retains the previous scene and
offers **Refresh and retry**. Sync and reset use immediate layout updates.

## Settings organization

Settings exposes the same nine panes on phone, tablet and desktop: Appearance
& input, Models, Voice, Accounts, Skills, Modules, Storage, Security, and Devices & agents.
Voice holds the dictation service (see [Choosing the dictation service](#choosing-the-dictation-service))
and the live-conversation persona (see [Live-conversation personas](#live-conversation-personas));
its groups each own their route and state, so the live-conversation service can
join the same pane without sharing a revision.
Theme and the single-key shortcut switch apply only on this device and live in
Appearance & input. Accounts holds provider sign-in and web-search settings;
Security holds passkeys, source-trust and data-sending rules, always-allowed tool
revocation and sign-out. Trust rules use exact-byte protected owner review and
apply only to future input; historical safety events stay unchanged. Origin and
opaque-tunnel rules have separate incoming-trust and recipient controls, with
sending permission off by default. Repository/organization scopes remain
explicitly disabled and unverified until the host advertises enforcement.
Non-owner callers and older hosts without mutation availability remain read-only.

Below 900px the tab strip scrolls horizontally; desktop groups the section
column by This device, This brain and Access. Arrow keys and Home/End move focus
without loading a pane; Enter/Space select it. Models remains the default and
selection survives resize. Module drafts and pending credentials keep their
existing navigation and dismissal protections.
Close and Escape return focus to the opener, including after a resize;
choosing another destination preserves that destination's focus.

Storage presents bounded inventory, per-capacity availability, a proportional map
and equivalent list, current file inspection, owner maintenance, and recoverable
attachment removal. See the [Storage guide](../../docs/storage.md) for the
measurement basis, layered history, pressure causes, optional Critical notices,
review flow and Undo conditions. `AppShell` includes the persistent Storage status;
it consumes server evidence and adds no rail/bar destination or shortcut.

## SVG files and printing

SVG files open in the image previewer. The Raw tab reads their source as
text from the authenticated raw-file route; SVG markup is never inserted
into the app document. The raw route keeps its existing restrictive CSP.

The app stylesheet selects the light colour scheme for browser print,
including when the screen theme is explicitly dark. An SVG embedded as an
image can use that scheme to choose its light palette; its own `@media print`
rules do not run inside the image. The share document shell already selects
light for exports.

### Bundle module content renderers

Import trusted UI entries in the deployment build and register them before the
first UI root renders. The import is ordinary bundled application code:

```ts
import { registerContentRendererPack } from "@schlessera/brain-ui-react";
import { contentRenderers } from "@odysseus/voyage-module/ui";
import moduleInfo from "@odysseus/voyage-module/package.json";

registerContentRendererPack(contentRenderers, {
  name: "voyage", // the module manifest name
  version: moduleInfo.version,
});
```

The pack implements the SDK `ContentRendererPack` interface. Its heavy components
may use `React.lazy` with a literal build-time import. Registering is idempotent
by pack identity; the first renderer claiming a language or extension wins.

Authenticated `/api/status` supplies configured active module declarations.
A declared fence or file whose pack is absent keeps its source code and shows
“Renderer not bundled.” An older server without declarations keeps the ordinary
code fallback. Roots discard declarations on account changes and reconnect.
With the root's explicit `config.devTools` enabled, a differing known module
version warns once per bundled/server version pair per root. Version warnings
do not change rendering. Production roots do not warn.

Content configuration supplies metadata only. It cannot select a URL or cause a
client import; rebuild the deployment to add a renderer. Static server entries
are registered independently through the SDK's trusted static registry.
