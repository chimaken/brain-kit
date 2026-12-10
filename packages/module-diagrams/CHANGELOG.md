# @schlessera/brain-module-diagrams

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1

## 0.45.0

### Minor Changes

- 5344dbf: Diagram routes adapt to where their boxes and the other routes are. Ports on a side are ordered by where each edge goes. Sides change when that avoids a crossing, and crossing another route now costs more than a detour. Outer routes nest around inner ones. A fan-out through a section that crossed itself 8 times now has no crossings.

  Routes keep 16px from a section's outline. Every `size: fit` image keeps a uniform 12px margin around everything drawn. On a named canvas, routes keep that margin, and `brain diagram check` warns with the new `margin` code about a node or group closer than 12px to the canvas edge.

### Patch Changes

- c29fd0f: The jobs and diagrams manifests no longer load their runtime when core imports them, which it does in every `brain` process (#4797). The jobs settings form reads its board labels and browser needs from `JOB_BOARDS` instead of instantiating every scrape adapter, and the scoring migration loads `yaml` on its first call; the diagrams manifest loads its hygiene check, the SVG model and `yaml` only when an audit runs the check. The settings form, the migration and the hygiene findings are unchanged.
- 2770d2f: Harden non-core packages and relays:

  - `@schlessera/brain-ui-sdk`: Classify oversized Gemini Files lifecycle responses (exceeding 1 MiB while within the turn byte allowance) as HTTP 502 `response_too_large` instead of `upstream_unreachable`, document `AdmissionSafety.pendingRecording`'s non-rejecting contract, and harden bare `pendingRecording()` awaits and `guardedStream` to fail closed without unhandled rejections (#5136).
  - `@schlessera/brain-scrape`: Bring the browser semaphore and session to parity with `@schlessera/brain-render-puppeteer` (synchronous `concurrency`/`maxQueue` validation, wait timeouts, `close()` rejecting queued waiters and preventing post-close relaunches, detached `page.close()`, bounded `browser.close()`, and `.unref()` on `idleTimer`) (#5148, #2498). Validate initial `http:`/`https:` schemes regardless of `addressPolicy`, pass `--` before the URL to `curl`, enforce streaming `maxBytes` caps and explicit status `0` transport errors on the proxy path, and cancel unread `response.body` before native 429/5xx retries (#5149).
  - `@schlessera/brain-module-jobs`: Validate `http:`/`https:` URLs in `openUrl` before spawning the platform browser launcher (#5154).
  - `@schlessera/brain-module-diagrams`: Route `brain diagram check` file arguments through `brainRelativeArgument` and `safeResolve`, matching `export` and `build` (#5155).
  - `@schlessera/brain-backend-claude`: Replace `as any` casts on `tool_progress` and OTLP `resourceLogs` payloads with runtime shape guards so malformed fields degrade cleanly (#5141).

- d2b0bc7: Apply the repository's oxfmt style to the diagram font measurement script.
- 87b913e: Diagram text is sized from the locked fonts' measured glyph widths instead of a rough per-letter estimate. Names that fit their box keep the standard size: "Captures + endurance" used to shrink to 9.9px in a 152px box. Labels and masks narrow to their real width.
- 5312d67: The measured font advance table moves into `skin.ts`, so diagram text sizing is unchanged but no longer adds a module to the reviewed browser capture inputs.
- 65bb1e4: Apply mechanical formatting to workspace source files.
- 74008ea: Rendered diagrams in chat and file views now sit in one frame like other content blocks: the title and compact Open diagram and Share diagram icon buttons share a header row, replacing the separate row with a large Open diagram button. The authored 320px layout still fits a 320px column, print shows the same paper drawing without the frame or actions, and shared output is unchanged. The kit's `IconName` gains `enlarge`.
- 6cb554f: Edge labels and ER cardinalities no longer land on a group heading. Previously a label's opaque mask could cover part of the heading, so the two texts painted over each other. When no clear position remains, `brain diagram check` now refuses the spec with `unroutable` instead of calling it valid.
- 3fce93b: **Breaking: `safeResolve` and `resolveWritable` from `@schlessera/brain/module` now give the strictest containment answer in every row (#3422).** They return `null` for:

  - an absolute path, even one inside the brain root;
  - any `..` segment, even when the result stays inside;
  - `:` or `\` in a segment;
  - a dangling symlink, even one whose target is inside;
  - a path that leaves the root through one symlink and comes back through another, since every existing component must now stay inside, not only the final path.

  A root whose realpath fails was already refused, and still is. The answer is still the canonical path.

  The CLI still accepts an absolute path argument inside the brain. Before resolving one, it converts it to a brain-relative path with the new `brainRelativeArgument(root, arg)`, which `@schlessera/brain/module` also exports for module commands. This covers `--out`, document paths and the other CLI path flags. An absolute path outside the brain is still refused, and so is one that reaches the outside through a symlink inside the brain or has a `..` segment.

  Migration for module authors: pass paths relative to the brain root. A module command that takes a path argument from the user passes it through `brainRelativeArgument(ctx.root, arg)` first, as the first-party commands do. To re-check an absolute path you already hold, such as an earlier answer from `safeResolve`, pass it relative to the root's realpath (`relative(safeResolve(root, ".")!, path)`). Normalise a link target before resolving it (`join(dirname(path), target)`) instead of sending its `..`. Do not rely on a dangling link to name a file you are about to create.

  The ui-sdk's `resolveInRepo` and the server's file `safeResolve` give the same answers. The SDK newly refuses `..`, `:` and `\`, dangling links and out-and-back links. The server newly refuses a missing brain root instead of falling back to the lexical path.

  The deny-direction containment checks now treat `/` as holding every absolute path. Before, a `/` source passed the worker launcher's refusal of "the brain or its ancestors" for a transport bind, a managed worktree generation and a reference source view, and the server's sync transport mounted a local remote of `/`. A host credential state directory of `/` was also accepted. All of these are now refused.

- a5cedbe: A swimlane with more than three steps now draws: its full canvas widens to fit its steps instead of refusing, and on a narrow screen the chat shows the summary and Open diagram. `brain diagram check` now builds axis-type geometry the way the renderer does, so a spec it calls valid no longer falls back to "Renderer failed. Showing source code."
- Updated dependencies [0238a18]
- Updated dependencies [92f1120]
- Updated dependencies [df1e105]
- Updated dependencies [e3bf372]
- Updated dependencies [8f43b9a]
- Updated dependencies [8f43b9a]
- Updated dependencies [23d6af8]
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [6dc22ae]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [4fdbaa2]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [4fdbaa2]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [788b9f0]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [1f2e466]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [e878e42]
- Updated dependencies [3edfc91]
- Updated dependencies [e878e42]
- Updated dependencies [3edfc91]
- Updated dependencies [dc54aa6]
- Updated dependencies [f940c26]
- Updated dependencies [e878e42]
- Updated dependencies [a184603]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [92f1120]
- Updated dependencies [ad56343]
- Updated dependencies [14b735a]
- Updated dependencies [35217d2]
- Updated dependencies [c25417e]
- Updated dependencies [2a8f7e0]
- Updated dependencies [5530438]
- Updated dependencies [7cba33a]
- Updated dependencies [2801c64]
- Updated dependencies [0b4e96f]
- Updated dependencies [4549834]
- Updated dependencies [4e6a2d8]
- Updated dependencies [c40d04d]
- Updated dependencies [5270e30]
- Updated dependencies [d6da8bf]
- Updated dependencies [0035761]
- Updated dependencies [561091e]
- Updated dependencies [4604ecc]
- Updated dependencies [8de5ecb]
- Updated dependencies [a7169cb]
- Updated dependencies [0ef4dff]
- Updated dependencies [65bb1e4]
- Updated dependencies [dbcab64]
- Updated dependencies [c2b42d7]
- Updated dependencies [44be369]
- Updated dependencies [4e65995]
- Updated dependencies [23e3288]
- Updated dependencies [2bd9041]
- Updated dependencies [a3395c4]
- Updated dependencies [8e9855e]
- Updated dependencies [6887b8c]
- Updated dependencies [5a0ce18]
- Updated dependencies [3fc052f]
- Updated dependencies [98a15b9]
- Updated dependencies [81c8fd1]
- Updated dependencies [8a197a1]
- Updated dependencies [f9b8dde]
- Updated dependencies [14d6986]
- Updated dependencies [dd50bf0]
- Updated dependencies [e1ce188]
- Updated dependencies [6f1d7d9]
- Updated dependencies [3624e5c]
- Updated dependencies [2b101ab]
- Updated dependencies [a3395c4]
- Updated dependencies [a3395c4]
- Updated dependencies [7e69bfd]
- Updated dependencies [e40cd41]
- Updated dependencies [c147ba4]
- Updated dependencies [3fce93b]
- Updated dependencies [69e4519]
  - @schlessera/brain@0.45.0

## 0.44.0

### Minor Changes

- d99f399: Add generated diagram paint tokens, accessible type and contrast checks, and optional authored narrow layouts; align shared dark and print cluster paint with the approved design.
- c1e1de0: Add sequence, swimlane, timeline and Gantt grammars with ordered geometry, checked budgets and readable themed rendering.
- af0547c: Enclose computed groups and headings in fit canvases without moving authored nodes. Previously accepted clipped fixed/narrow inputs now fail validation. Report scene_bounds for clipped fixed groups and layout findings for clipped narrow groups, and honor nonzero viewBox origins in client, static and flattened exports, annotations and legends.
- 05d6c73: Ship the diagram authoring skill and generated module workflow instructions, with worked examples and type-reference routing. Distinguish structured diagram figures from pictorial image generation and correct the shipped node-link check commands.
- 61c73e2: Add diagram SVG/PNG/PDF export, owned light/dark Markdown build pairs and fresh-source hygiene. Expose concrete GFM fence extraction and offline HTML artifact rendering helpers through the module API.
- a769d0f: Add accessible inline and static diagram renderer packs with authored narrow layouts, readable viewer fallback and print-themed sharing.
- d585b09: Add the diagrams module scaffold with help-only CLI and pinned upstream review tooling.
- dd22d23: Add the pure free-layout `buildDiagram` and neutral `DiagramTree` API with rounded orthogonal routing, fanned ports, single-owner crossing hops and measured opaque label masks. Diagram checks now name edges whose geometry cannot satisfy the routing rules.
- 0d2a40c: Add the versioned diagram YAML schema and `brain diagram check` for standalone files and Markdown fences, with strict fields, reference integrity, editorial budget warnings, and free-layout grid and overlap checks.
- 52e672b: Add quadrant, layer, pyramid, funnel, loop, flywheel and Venn grammars with shared typed geometry, token paint, budgets and packaged Odysseus examples.
- 99c67ce: Preserve common callout text and target association in shared client/static,
  print and summary output. Add preferred-side hints and readable sans notes.
  Repeated-target notes share a target key and grouped band, with every full
  note and its original source index. Wide frames use two columns; narrow
  frames keep one. Unmarked and semantic-only targets retain explicit notes
  without invented geometry.

  Breaking validation change: fixed named canvases with neither readable
  collision-free inline placement nor notes-band room now return `callout_room`.
  Reserve annotation space or choose `size: fit`. When repeated notes still fit
  inline but their band does not, preserve all of them inline; this exception
  does not expand the validation break. Previously accepted `fit` sources remain
  valid.

- 9b7e77a: Add typed architecture containment, flowchart, state, tree, ER and dependency
  semantics to v1 diagrams, with shared client/static shapes, readable cardinalities,
  rank/cycle and per-type checks, and Odysseus examples with browser baselines.

### Patch Changes

- 789f407: Allow valid labels beside rounded connector elbows by bounding the actual quarter arcs while preserving the 8px path clearance.
- Updated dependencies [603a754]
- Updated dependencies [c69d04e]
- Updated dependencies [04a6595]
- Updated dependencies [d2bb3b3]
- Updated dependencies [61c73e2]
- Updated dependencies [800d965]
- Updated dependencies [bde209b]
- Updated dependencies [ff70ec1]
- Updated dependencies [dc5d3c7]
- Updated dependencies [69151ca]
- Updated dependencies [4931275]
- Updated dependencies [caae12d]
- Updated dependencies [918b34a]
- Updated dependencies [caae12d]
- Updated dependencies [c5d2755]
- Updated dependencies [8476426]
- Updated dependencies [caae12d]
- Updated dependencies [79bab30]
- Updated dependencies [d5692af]
- Updated dependencies [1faf79c]
  - @schlessera/brain@0.44.0
