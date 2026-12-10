# @schlessera/brain-module-images

## 0.45.1

### Patch Changes

- @schlessera/brain@0.45.1
- @schlessera/brain-common@0.45.1

## 0.45.0

### Minor Changes

- a875fa5: `brain image --format gif` makes animated GIFs with the GPT Image 2.6 models, for new images and for edits with `--ref`. `--frames` (2-16) and `--frame-duration` (20-2000 ms) set the loop; without them OpenAI applies its defaults of 9 frames at 200 ms. GIF with `--mask` or `--transparent`, GIF on a 2.5 or Gemini model, and frame flags without `--format gif` are refused before any request. OpenAI serves GIF only to organizations with GIF preview access, and a refusal for missing access says so. A dry run reports a GIF's cost as unknown.
- 38aeb5f: `brain image --format svg` has the GPT Image 2.6 models author a static SVG for a new image, written as a `.svg` file. SVG with `--ref`, `--mask` or `--transparent`, and SVG on a 2.5 or Gemini model, are refused before any request. A returned SVG that contains a script, an event handler, a `foreignObject`, an embedding element, a DOCTYPE, an `@import`, or a reference outside the document is refused and not written. An SVG's cost is reported as unknown.
- 87a39e8: `brain image` now defaults to `gpt-image-2.6-sunburst`, and `gpt-image-2.6-flare` can be picked by name with `--model` or `preferredModels` (#3782). Both 2.5 models stay supported by name and are no longer chosen automatically while a 2.6 model is available.

  Without `--quality`, every OpenAI request is now sent `quality: "max"` instead of leaving the choice to the API (`auto`). Max is the highest and most expensive tier: at 1024x1024 its output tokens cost about $0.21, against about $0.006 at `low`. To keep the old behaviour, pass `--quality auto`, or pass a lower tier. A dry run with `--size` or `--aspect` now gives a price without `--quality`.

  The new `--complexity low|medium|high` flag sets how much a GPT Image 2.6 model plans before it renders. It has no separate fee. Without the flag, the 2.6 models are sent `high`. The 2.5 models and Gemini do not take complexity. Naming it with one of them, or giving a value outside the three, is refused before any request.

  The retired-model error now names `gpt-image-2.6-sunburst` and `gpt-image-2.6-flare` as the replacements.

- 631bbae: `brain image --markup <path>` sends an annotation layer with an edit on the GPT Image 2.6 and 2.5 models: a transparent PNG the size of the first `--ref`, posted as the `markup` part of `/v1/images/edits`. Markup without a `--ref`, with `--mask`, that is not a PNG with an alpha channel, whose size differs from the first reference (measured after a JPEG's EXIF orientation), past 16,777,216 pixels or 50 MB, or on Gemini is refused before any request.

### Patch Changes

- 141c243: Agents can ask the user to mark up an image (#3975). `request_image_markup` opens a markup editor in the browser, where the user draws arrows, ellipses, freehand strokes and short notes on the image. The host saves the drawing as a transparent PNG layer, sized exactly like the displayed image (after EXIF rotation), under `.brain/scratch/markup/`. The tool returns the layer's path, its size, the mark counts and the note texts, ready for `brain image --ref <image> --markup <layer>`. A mask says where pixels may change; markup says what should change.

  - **The layer can use the CLI's full 52,428,800 bytes (50 MiB).** It is uploaded over its own bounded route (`POST /api/markup/:requestId`), not the 12,000,000-byte WebSocket frame. The browser measures the PNG before sending it, and the server enforces the same limit: exactly 50 MiB is accepted, one byte more is refused, and the editor stays open with the reason.
  - **The host writes the file, never the agent.** It picks the name `<image>.<hash>.markup.png`, adds `-2`, `-3` for repeat submissions instead of overwriting, and refuses to write through links. Before writing, it rechecks under the lock:
    - the image's hash and size;
    - the directory chain;
    - protected paths;
    - turn authority, membership and cancellation.
  - **The editor needs a screen.** Voice and no-grant turns refuse the tool, as does a host without a browser that can show the editor; nothing is written. Closing the editor returns "The user closed the markup editor".
  - **Both chat backends register it** in their stable tool roster, after `request_image_mask`. `request_image_mask`, its 8 MiB cap and the general frame limit are unchanged.
  - **The transcript shows a receipt:** the layer over the image placeholder, the marks, the notes, the size and both paths. A refusal is stated in the result's own words.

  The images module's PNG, JPEG and WebP header reader now lives in `@schlessera/brain-common/internal/image-header`, so the server and the CLI read sizes with the same code. The module still exports it under its existing names.

- 8f56a3e: Internal: removes code only tests used (#4697). The jobs module drops the unexported-from-root `SOURCE_STATUSES` list and `BaseAdapter`'s two forwarding methods (the SimplyHired and We Work Remotely adapters call `stripHtml` and `parseRssItems` from `@schlessera/brain-scrape` directly); the images module drops `sizeToNearestGeminiAspect`, which no report called. No entry-point export, CLI output or stored field changes.
- 82b4117: Provider and scrape HTTP answers are read within a deadline and a byte bound (#5252).

  - **`@schlessera/brain-common`** gains the internal entry `./internal/bounded-http`: scrape's bounded body reader, moved here unchanged, and `fetchBounded`, which sends one request and reads its body under one deadline over headers and body and one byte cap, cancelling a late or oversized answer.
  - **`@schlessera/brain-scrape`** reads bodies through that shared reader. No behaviour change.
  - **`@schlessera/brain-module-images`**: OpenAI and Gemini calls, error answers included, are read within ten minutes and 512 MiB. Before, a provider that stalled mid-answer held the call forever and an answer of any size was buffered whole. A stalled answer now fails with `response not complete within 600000 ms` (retryable); an oversized one with `response body exceeds 536870912 bytes`.
  - **`@schlessera/brain-compute-boat`**: a successful JSON answer is read up to 16 MiB; past it the read fails and its effect is unknown, where before it was buffered whole. A body that stalls is cancelled when the call's signal fires, even through a transport that does not tie the body to it.

- 65bb1e4: Apply mechanical formatting to workspace source files.
- 22af57c: A refused network request now says why, so the agent stops blaming the remote service or the user's account (#3431). The turn egress proxy answers every refusal with a policy cause with a status text and body naming it: a tainted session's host outside its allow-list (with what tainted the session and what the user can do), the egress deny or allow list, the turn's byte limit, or an unapproved outward host. `curl -v`, `git` and HTTP clients show the reason. A relayed provider request that the proxy refuses reports the cause in its error message and in a new `error.reason` field. `brain image` shows that message without the OpenAI "region not supported, or the org is not verified" hint, which still appears for a genuine OpenAI 403. The system prompt gains a line naming these causes. `startEgressProxy`'s `taint` option gains an optional `cause` callback.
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

- Updated dependencies [0238a18]
- Updated dependencies [92f1120]
- Updated dependencies [df1e105]
- Updated dependencies [e3bf372]
- Updated dependencies [8f43b9a]
- Updated dependencies [8f43b9a]
- Updated dependencies [23d6af8]
- Updated dependencies [86003b2]
- Updated dependencies [ee55de1]
- Updated dependencies [141c243]
- Updated dependencies [8688349]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [c5b1e88]
- Updated dependencies [8f56a3e]
- Updated dependencies [6dc22ae]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [cf10c5a]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [6dc22ae]
- Updated dependencies [c5b1e88]
- Updated dependencies [b26ba78]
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
- Updated dependencies [82b4117]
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
- Updated dependencies [a3395c4]
- Updated dependencies [7e69bfd]
- Updated dependencies [e40cd41]
- Updated dependencies [70970e4]
- Updated dependencies [c147ba4]
- Updated dependencies [3fce93b]
- Updated dependencies [69e4519]
  - @schlessera/brain@0.45.0
  - @schlessera/brain-common@0.45.0

## 0.44.0

### Minor Changes

- 69151ca: The `brain` CLI's paid providers work again in governed and strict turn workers, through a metered host relay, and the worker still holds no provider key (#1673). On a host with managed native storage, each such turn gets a relay beside its egress proxy. Gemini embeddings, Gemini completions without video, Anthropic completions, and OpenAI and Gemini images send their native requests to it. The server adds the key, records each request's usage on the turn, counts it toward the turn, conversation and day budgets, and refuses the next request with `budget_exceeded` once a budget is blocked. Nothing is reserved, so requests already in flight can take a budget slightly past its stop. `brain search` uses its vectors again instead of falling back to keyword results. The relay refuses streamed requests, caps how many requests and request bytes it holds at once, and replaces any copy of the key in a response with `[redacted]`. `brain video watch` and the `jev` reranker are not relayed and still report `provider_unavailable`.

  A relayed Claude API-key turn no longer breaks `anthropic-haiku`. The CLI used to send the turn's inference placeholder and fail authentication; it now reaches the host's `ANTHROPIC_API_KEY` through the relay.

  Credentialed maintenance (search from the UI, cron jobs, module actions) on those hosts also runs without `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or the brain's `.env*`, and uses its own relay. A run started from a turn's tool is charged to that turn; any other run counts toward the UTC day. Keys the relay does not carry, such as `TYPESAFE_API_KEY`, stay as before. Hosts without managed native storage are unchanged, and worker-host status says so.

  The budget receipt's `coverage` now reads "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered". Receipts stored earlier keep the old text, and the schema accepts both. Gemini embeddings are priced at Google's list price per input modality. Image requests stay unpriced, and their reported tokens count toward the unpriced-token stops.

  **Migration:** the relay sends a key only to its own first-party origin. If you point a built-in provider at a custom endpoint (`GOOGLE_GEMINI_BASE_URL`, `GEMINI_BASE_URL`, `OPENAI_BASE_URL`), or use a custom `apiKeyEnv`, list that key and exact origin in the new `BRAIN_UI_CLI_PROVIDER_ORIGINS`, for example `GEMINI_API_KEY=https://gateway.ithaca.invalid`. Until you do, the relay refuses those requests. Keys must be in the server's environment; a key kept only in the brain's `.env` no longer reaches relayed maintenance. A governed turn with an `allowlist` egress policy needs the provider's host on that allowlist.

### Patch Changes

- 05d6c73: Ship the diagram authoring skill and generated module workflow instructions, with worked examples and type-reference routing. Distinguish structured diagram figures from pictorial image generation and correct the shipped node-link check commands.
- 1faf79c: Governed and strict turn workers no longer receive the `brain` CLI's provider keys (#1666). A worker keeps only its own inference credential where the host does not relay it, plus any name an operator admits through `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. `GEMINI_API_KEY`, `OPENAI_API_KEY`, `TYPESAFE_API_KEY` and the other provider credentials stay on the host. The brain's `.env*` files were already unreadable in these workers, and now there is a test for that.

  A `brain` command that needs a withheld key names the provider and the key, and falls back where it can. `brain search` returns keyword results, `brain index --embeddings` builds a keyword index, and an enabled `jev` reranker keeps lifecycle order. `brain process`, `brain image` and `brain video watch` refuse, because the built-in providers' own missing-key errors name a withheld key too. Each notice ends in a `[provider_unavailable …]` token. The worker learns which keys it lacks from the new `BRAIN_WITHHELD_KEYS` variable, which holds names only. The server records each token in a tool's result as a `provider_unavailable` governance event, at most 20 per turn. The capabilities note now says that secrets are hidden and names the keys a worker keeps.

  To keep the old behaviour for a key until the metered relays land (#1673), admit it explicitly with `BRAIN_UI_SUBPROCESS_ENV_EXTRA`. Outside a worker, a brain without keys behaves as before.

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
- Updated dependencies [066107c]
- Updated dependencies [918b34a]
- Updated dependencies [caae12d]
- Updated dependencies [c5d2755]
- Updated dependencies [8476426]
- Updated dependencies [caae12d]
- Updated dependencies [79bab30]
- Updated dependencies [d5692af]
- Updated dependencies [1faf79c]
  - @schlessera/brain@0.44.0
  - @schlessera/brain-common@0.44.0

## 0.43.1

### Patch Changes

- @schlessera/brain@0.43.1
- @schlessera/brain-common@0.43.1

## 0.43.0

### Patch Changes

- @schlessera/brain@0.43.0
- @schlessera/brain-common@0.43.0

## 0.42.1

### Patch Changes

- @schlessera/brain@0.42.1
- @schlessera/brain-common@0.42.1

## 0.42.0

### Patch Changes

- 4914236: A write into the scratch area no longer deletes its own output when files linked from retained conversations already exceed the 1 GB cap. `brain render`, `brain geo map`, `brain okf export`, `brain image` and the chat UI's scratch mask now protect the files they just wrote during the prune that follows, so a successful report always names files that exist. Later prunes treat that output like any other unlinked file; the seven-day and 1 GB defaults are unchanged and pinned overage is still reported.
- Updated dependencies [52cbd1d]
- Updated dependencies [8b4fbdc]
- Updated dependencies [3b408f8]
- Updated dependencies [5876df6]
- Updated dependencies [f5433b3]
- Updated dependencies [185803c]
- Updated dependencies [999dbe6]
- Updated dependencies [46056f6]
- Updated dependencies [703a922]
- Updated dependencies [1283ca4]
- Updated dependencies [7a10cdf]
- Updated dependencies [b8862b3]
- Updated dependencies [4914236]
  - @schlessera/brain-common@0.42.0
  - @schlessera/brain@0.42.0

## 0.41.0

### Minor Changes

- a4120ed: Add `@schlessera/brain/module`, the supported entry for module authors (`@experimental` until 1.0). It carries the path-containment and atomic-write helpers (`safeResolve`, `resolveWritable`, `writeFileSafely`, `WriteRefusedError`), the scratch helpers, frontmatter splitting and generated regions, `buildTaxonomy`, `getMarkdownFiles`, `runRegistry`, and completion-provider resolution (`resolveCompletionProvider`, `geminiCompletions`, `GEMINI_FLASH_MODEL`). `CommandContext` gains an optional `completions`, the brain's `completions` config block, so a module command honours the configured provider. The first-party modules now use this entry instead of `@schlessera/brain/internal`, so a module published outside this repository can do everything they do. `GEMINI_FLASH_MODEL` is now typed `string` rather than its literal value.
- 825cd04: Breaking (pre-1.0, ruled on #343 question 1): package entry points now export only the supported API. Names that only brain-kit's own packages used moved to `/internal` entry points, which have no compatibility guarantee and need the same lockstep version: `@schlessera/brain/internal` (path-safety, scratch, generated-region, taxonomy, context and write helpers, in addition to the existing native-handle helpers), and the new `@schlessera/brain-scrape/internal`, `@schlessera/brain-render-template/internal`, `@schlessera/brain-ui-kit/internal`, `@schlessera/brain-ui-server/internal` and `@schlessera/brain-ui-sdk/internal/client`; `@schlessera/brain-ui-sdk/internal` and `@schlessera/brain-backend-pi/internal` gain entries. Other incidental exports were removed: core's database, indexing, ingestion, search, archive, audit, validation, skills-discovery and config-loading functions (use `@schlessera/brain/queries` for content-index reads), the modules' ledger, scoring, routing and database helpers, pi's runtime building blocks, Claude's model-discovery helpers, ui-sdk's per-kind block schemas, tone tables, classification and web-search internals, ui-server's route, cron, staging and keyterm helpers, ui-react's URL helpers and default-root singletons, and the link-policy duplicates on the ui-kit root (use `@schlessera/brain-ui-kit/links`). Every removed or moved name, with its migration path, is listed in `docs/decisions/public-export-boundary.md`. The supported surface includes every type reachable through a public signature; from 1.0, breaking it needs a major version.

### Patch Changes

- 1caadca: Add `@schlessera/brain-common`, an internal-only package with no compatibility promise. Its `./internal/env` entry holds the environment descriptor core and `./internal/frontmatter` holds the cache-free `parseFrontmatter`. The packages that carried byte-identical copies of these files now depend on it instead. Environment and frontmatter parsing behave exactly as before, and every public export is unchanged. module-finance, module-jobs, module-travel and ui-server no longer depend on `gray-matter` directly.
- Updated dependencies [8e5c9e8]
- Updated dependencies [b0815ec]
- Updated dependencies [62cf4d6]
- Updated dependencies [a8f884f]
- Updated dependencies [6cb61cb]
- Updated dependencies [20557bf]
- Updated dependencies [b81ff20]
- Updated dependencies [1caadca]
- Updated dependencies [a4120ed]
- Updated dependencies [08663e0]
- Updated dependencies [825cd04]
- Updated dependencies [e12287d]
- Updated dependencies [2edf82b]
- Updated dependencies [2907722]
- Updated dependencies [1a943d8]
- Updated dependencies [1de5e19]
- Updated dependencies [651718a]
- Updated dependencies [d57dc62]
- Updated dependencies [e632b50]
- Updated dependencies [dbea4f5]
- Updated dependencies [ae61e82]
- Updated dependencies [d4eff9f]
- Updated dependencies [a95a924]
- Updated dependencies [8cb13a6]
- Updated dependencies [a26209c]
- Updated dependencies [7719bca]
- Updated dependencies [2a7de32]
- Updated dependencies [83585eb]
- Updated dependencies [9072d22]
- Updated dependencies [b300bb3]
- Updated dependencies [d641a7d]
  - @schlessera/brain@0.41.0
  - @schlessera/brain-common@0.41.0

## 0.40.0

### Minor Changes

- eb8e42c: `brain image --dry-run` now prices a GPT Image 2.5 request when you give a quality and a size. The size can come from `--size`, or from an `--aspect` the command turns into pixels. The estimate comes from the output-token calculator in OpenAI's image generation guide, which covers both Sunburst and Flare, and does not include input tokens. With `auto` quality or no size, `estimatedCostUsd` stays `null`.

  A `--size` that is not `WIDTHxHEIGHT` or `auto`, such as `big` or `1024x`, is now refused before the provider is called. Previously it went to the API unchecked.

- 9ee9482: `brain image` now defaults to `gpt-image-2.5-sunburst` and supports `gpt-image-2.5-flare` by name (`--model` or `preferredModels`). Both models take transparent backgrounds on png or webp, masks, custom sizes and the new `xhigh` and `max` quality tiers. A transparent request stays on the selected model, and an explicit Flare stays Flare. `--quality xhigh|max` is sent as given, never lowered to `high`.

  **Retired models:** `gpt-image-2` and `gpt-image-1.5` are no longer supported, and nothing falls back to them. Naming either in `--model`, `preferredModels` or `disabledModels` fails before any request with an error that names both replacements. To migrate, replace `gpt-image-2` with `gpt-image-2.5-sunburst` (or `gpt-image-2.5-flare` for speed). Remove any `gpt-image-1.5` pin, because transparency no longer needs a separate model. A retired ID in `disabledModels` no longer hides anything, so replace it with the 2.5 model you mean to hide.

  A transparent JPEG, an unknown `--quality` or `--format`, and a custom `--size` outside OpenAI's rules (16px grid, 3840px edge, 3:1 ratio, 0.65-8.3MP) are now refused before the provider is called.

  Cost: OpenAI publishes no per-image price for the 2.5 models and bills them per token. Before a call, their cost is unknown: `approxCostUsd1K` in `brain image models --json` and `estimatedCostUsd` in a `--dry-run` are `null` for them. After a call, `costUsd` is computed from the token usage the API reported at the published rates, and is `null` when the reply carries no usage. The JSON envelopes keep their keys. `ModelCapabilities.approxCostUsd1K` is now `number | null`. The package export `estimateOpenAiCost` is replaced by `openAiCostFromUsage`. `brain image` output is not part of the integration contract.

- c8e81ad: Add module dormancy, context estimates and source-preserving CLI toggles with explicit instruction ownership and legacy migration checks.

### Patch Changes

- Updated dependencies [b1b83cd]
- Updated dependencies [e977423]
- Updated dependencies [113fa0a]
- Updated dependencies [6b311b2]
- Updated dependencies [fe5c751]
- Updated dependencies [eac3e7a]
- Updated dependencies [5df68f6]
- Updated dependencies [c926d42]
- Updated dependencies [f19da8b]
- Updated dependencies [22ed27c]
- Updated dependencies [9c830e4]
- Updated dependencies [36ad7da]
- Updated dependencies [523ffa8]
- Updated dependencies [c8e81ad]
- Updated dependencies [a39b7bc]
- Updated dependencies [4503591]
- Updated dependencies [fb992c8]
- Updated dependencies [2898ef1]
- Updated dependencies [619ee2b]
- Updated dependencies [2480efe]
- Updated dependencies [a4cc575]
- Updated dependencies [d981938]
- Updated dependencies [ac34a83]
- Updated dependencies [56a9005]
- Updated dependencies [67c7403]
- Updated dependencies [878e6cf]
- Updated dependencies [a5e1ecf]
- Updated dependencies [e977423]
- Updated dependencies [502d6d9]
- Updated dependencies [fa6a62c]
- Updated dependencies [17146c4]
  - @schlessera/brain@0.40.0

## 0.39.0

### Patch Changes

- Updated dependencies [0c19962]
- Updated dependencies [ba23fcc]
  - @schlessera/brain@0.39.0

## 0.38.0

### Minor Changes

- d350daa: Transient output now has a place inside the brain: the scratch area, `.brain/scratch/`. `brain render --scratch` and `brain image --scratch` write there, under a name unique to each run, and so does `brain render -` without `--out`. The chat UI can open anything written there, it is never committed, indexed or exported, and it is pruned after 7 days or past 1 GB (after each of these writes, by `brain maintain`, hourly by the chat server, and by the new `brain scratch clean|prune`). Nothing writes there until git excludes the directory itself (`brain doctor --fix` adds the line, new brains have it from the template, and outside a git repository the line is required all the same, read by git), nothing is written to or pruned from a `.brain` or `.brain/scratch` that is a symlink, and every write goes to a temporary sibling renamed onto its name, so it never writes through a planted link. That covers every one of brain's own transient writers, wherever it is pointed: `brain render --out`, `brain image --out`, `brain okf export --out`, and a mask requested beside a draft in scratch, which now prunes like the others.

  Behaviour change: `brain render --out`, `brain image --out` and `brain okf export` never write through a symlink any more: a target whose entry is a link is refused, and every write goes to a temporary sibling renamed onto the name. `brain render` and `brain image` no longer accept paths under the system temp directory. A file there could not be opened from the UI. Use `--scratch` instead. `resolveWritable` now returns the path or `null`.

  `brain scratch clean|prune --json` reports `failed: [{ path, reason }]` (additive) for files the OS would not remove, and exits 2 when there are any; `brain maintain` reports its scratch step as failed the same way. A replaced output file keeps its mode. `BrainUiApp.close()` now returns a promise that resolves once the scratch prune pass in flight, if any, has been killed and has exited; await it before tearing down.

### Patch Changes

- 4224247: Source comments, the `BRAIN_UI_CHROME_NO_SANDBOX` description, and the `generate-pdf` and `image-gen` skills no longer describe one particular deployment. They say what a deployment may or may not have instead.
- Updated dependencies [1751c05]
- Updated dependencies [ee55f82]
- Updated dependencies [6757475]
- Updated dependencies [e2325b2]
- Updated dependencies [3c2b20e]
- Updated dependencies [3bcb130]
- Updated dependencies [8c6a3f5]
- Updated dependencies [9ce7d84]
- Updated dependencies [61d2869]
- Updated dependencies [93e12bd]
- Updated dependencies [8c97273]
- Updated dependencies [60e9fbd]
- Updated dependencies [bad7650]
- Updated dependencies [0268bf1]
- Updated dependencies [7668c7c]
- Updated dependencies [3c1310c]
- Updated dependencies [a57da97]
- Updated dependencies [25e4911]
- Updated dependencies [00391fd]
- Updated dependencies [c7aed00]
- Updated dependencies [2ed2d21]
- Updated dependencies [a554aa7]
- Updated dependencies [e499c82]
- Updated dependencies [e89de6e]
- Updated dependencies [968d151]
- Updated dependencies [1c30db2]
- Updated dependencies [995ed30]
- Updated dependencies [d176c64]
- Updated dependencies [5bef3b7]
- Updated dependencies [ff9ebc2]
- Updated dependencies [6b30469]
- Updated dependencies [5d9a179]
- Updated dependencies [55fe04c]
- Updated dependencies [a59b3b1]
- Updated dependencies [548561f]
- Updated dependencies [2fac781]
- Updated dependencies [48377ab]
- Updated dependencies [6f9ab3b]
- Updated dependencies [82f6b55]
- Updated dependencies [54b21fe]
- Updated dependencies [5b9daa4]
- Updated dependencies [2d59201]
- Updated dependencies [8e5229a]
- Updated dependencies [dd5e87f]
- Updated dependencies [d1ad02b]
- Updated dependencies [2b02102]
- Updated dependencies [97baef6]
- Updated dependencies [f82fc83]
- Updated dependencies [9c53741]
- Updated dependencies [8e84ba8]
- Updated dependencies [d4b62d3]
- Updated dependencies [acd47da]
- Updated dependencies [faba978]
- Updated dependencies [3b71a3a]
- Updated dependencies [b5bf884]
- Updated dependencies [ff023f6]
- Updated dependencies [18c4495]
- Updated dependencies [d350daa]
- Updated dependencies [e4b5251]
- Updated dependencies [51ad062]
- Updated dependencies [7e5e363]
- Updated dependencies [bc10acc]
- Updated dependencies [2025590]
- Updated dependencies [4224247]
- Updated dependencies [5b8e614]
- Updated dependencies [cc5b868]
- Updated dependencies [cb19184]
- Updated dependencies [48c4000]
- Updated dependencies [7c513fb]
- Updated dependencies [02b3d13]
- Updated dependencies [2cb91e2]
- Updated dependencies [4cdb0c3]
- Updated dependencies [806d061]
- Updated dependencies [532347f]
- Updated dependencies [02b2c85]
- Updated dependencies [803a496]
  - @schlessera/brain@0.38.0

## 0.37.0

### Patch Changes

- Updated dependencies [dd8ae8a]
- Updated dependencies [0970d31]
- Updated dependencies [b3529ac]
- Updated dependencies [5f7dbb5]
- Updated dependencies [e802456]
- Updated dependencies [acad158]
- Updated dependencies [ac94af4]
- Updated dependencies [95ef35d]
- Updated dependencies [731282f]
- Updated dependencies [2d553e2]
- Updated dependencies [fb1d784]
- Updated dependencies [4fc7f0b]
- Updated dependencies [4157941]
- Updated dependencies [0d28bae]
- Updated dependencies [f4edb02]
- Updated dependencies [af2affb]
  - @schlessera/brain@0.37.0

## 0.36.0

### Patch Changes

- @schlessera/brain@0.36.0

## 0.35.0

### Patch Changes

- Updated dependencies [545f2f9]
- Updated dependencies [7a4b5af]
- Updated dependencies [cc48069]
- Updated dependencies [1ddc4bb]
- Updated dependencies [60e05c6]
- Updated dependencies [84b748c]
- Updated dependencies [8adb53d]
  - @schlessera/brain@0.35.0

## 0.34.1

### Patch Changes

- @schlessera/brain@0.34.1

## 0.34.0

### Patch Changes

- @schlessera/brain@0.34.0

## 0.33.1

### Patch Changes

- @schlessera/brain@0.33.1

## 0.33.0

### Patch Changes

- Updated dependencies [54725c0]
  - @schlessera/brain@0.33.0

## 0.32.0

### Patch Changes

- @schlessera/brain@0.32.0

## 0.31.0

### Patch Changes

- @schlessera/brain@0.31.0

## 0.30.1

### Patch Changes

- @schlessera/brain@0.30.1

## 0.30.0

### Patch Changes

- @schlessera/brain@0.30.0

## 0.29.0

### Patch Changes

- @schlessera/brain@0.29.0

## 0.28.1

### Patch Changes

- @schlessera/brain@0.28.1

## 0.28.0

### Patch Changes

- Updated dependencies [e381a99]
  - @schlessera/brain@0.28.0

## 0.27.0

### Patch Changes

- @schlessera/brain@0.27.0

## 0.26.0

### Patch Changes

- @schlessera/brain@0.26.0

## 0.25.0

### Patch Changes

- @schlessera/brain@0.25.0

## 0.24.0

### Patch Changes

- @schlessera/brain@0.24.0

## 0.23.0

### Patch Changes

- @schlessera/brain@0.23.0

## 0.22.0

### Patch Changes

- @schlessera/brain@0.22.0

## 0.21.0

### Patch Changes

- @schlessera/brain@0.21.0

## 0.20.0

### Patch Changes

- @schlessera/brain@0.20.0

## 0.19.0

### Patch Changes

- @schlessera/brain@0.19.0

## 0.18.0

### Patch Changes

- @schlessera/brain@0.18.0

## 0.17.0

### Patch Changes

- 210446f: Unify boolean environment parsing across all packages: every boolean variable
  now accepts 1/true/on/yes and 0/false/off/no (case-insensitive, trimmed), and
  an unset, empty, or unrecognised value falls back to the variable's documented
  default instead of being misread. Defaults and directions are unchanged;
  previously `"1"`-only flags (the Chrome sandbox switches, `TRUST_PROXY`,
  `BRAIN_UI_DANGEROUSLY_DISABLE_AUTH`, `BRAIN_UI_ALLOW_PASSWORD`,
  `BRAIN_UI_ALLOW_LOOPBACK_ORIGIN`) accept the full truthy set, and the disable
  set for `BRAIN_UI_REVERSE_GEOCODE` / `BRAIN_UI_MODEL_DISCOVERY` gains `no`.
  `NO_COLOR` keeps its presence-based contract. Published descriptor types
  (`ENV_VARS` shapes) are unchanged.
- a714ee1: Per-package `test` scripts now pass `--timeout 30000`, so `bun run test` inside a package no longer flakes on bun's 5s default when suites spawn the CLI.
- ef519d1: Harden the publish surface: what a consumer installs now matches what the
  declarations, bundler and runtime actually reach for.

  - `@schlessera/brain-backend-pi` declares `@earendil-works/pi-agent-core`
    (exact-pinned, like its sibling pi pins) instead of borrowing it from
    hoisting — its public `history.d.ts` types reference the package, so a
    strict installer (pnpm, npm with isolated modes) could not typecheck it.
  - `@schlessera/brain-ui-react` sets `sideEffects` to `["**/*.css"]` — the
    blanket `false` licensed bundlers to tree-shake a direct
    `import "@schlessera/brain-ui-react/styles.css"` away entirely.
  - `./theme.css` now resolves from `dist/` (copied verbatim at build) like
    `./styles.css` already did, so both stylesheets survive a dist-only tarball
    and the export map is uniform. The import specifier is unchanged.
  - `@schlessera/brain-module-finance`, `-images` and `-speaking` declare the
    same optional `@types/bun` peer that `-jobs` already carried: their module
    declaration graphs reach `bun:sqlite` types through `@schlessera/brain`.
  - Every package exports `"./package.json"` — tooling like Vite, Tailwind and
    Jest stats it, and the export map previously made that unreachable.
  - `engines.bun` is aligned with reality: bun-runtime packages require
    `>=1.3.5` (the CVE-2026-24910 floor `brain doctor` warns below), and
    packages that import cleanly under plain Node carry no bun engines field.
    Scrape keeps its (bumped) engines despite importing node-clean: its proxy
    fetch path shells out through `Bun.spawn`, so the runtime constraint is
    real even though the import is not.
  - Backend loading in `@schlessera/brain-ui-server` uses `await import()`
    instead of CJS `require()`, and only "the backend package itself is not
    installed" maps to the install-hint error. An installed-but-broken backend
    (missing transitive dep, syntax error, `ERR_REQUIRE_ESM`) now surfaces its
    real error instead of a misleading "not installed".

- Updated dependencies [210446f]
- Updated dependencies [6e1fd43]
- Updated dependencies [a714ee1]
- Updated dependencies [ef519d1]
  - @schlessera/brain@0.17.0

## 0.16.0

### Patch Changes

- @schlessera/brain@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [4d3d28a]
- Updated dependencies [0af99c4]
  - @schlessera/brain@0.15.0

## 0.14.0

### Minor Changes

- 59de559: - Added: every package reads the environment in one chokepoint that declares
  each variable, exports the contract (`ENV_VARS`, `resolveEnv`, `readEnvVar`)
  from the package entry, and generates its README env table from it.
  - Added: `ui-server` exports a resolved `ServerConfig` and returns an app handle
    (`config`, `db`, `wsHost`, `isTurnActive`, `cancelActiveTurns`, `close`), so
    two differently-configured apps coexist in one process.
  - Added: `openBrainDb`/`withBrainDb` gate every `brain.db` read on
    `schema_version`; `assertBackendResolvable` refuses to boot when the selected
    agent backend is not installed.
  - Changed: `@schlessera/brain-backend-claude` is an optional peer of
    `ui-server`, not a dependency — a deployment declares the backend it uses.
  - Changed: the module contract carries the config generic through
    `CommandContext`, `HygieneContext` and `CommandModule`, so a module author no
    longer casts a value the loader already validated.
  - Changed: the Gemini providers no longer delete and restore `GOOGLE_API_KEY`
    around client construction.
  - Removed: `configureDb`, `getDb`, `closeDb`, `configureWsHost`,
    `defaultWsHost`, `cancelActiveTurn`, `isTurnActive`, the `brainClient`
    namespace and the `getBackends`/`getBackendsInfo` module functions — their
    replacements live on the app handle.

### Patch Changes

- Updated dependencies [59de559]
  - @schlessera/brain@0.14.0

## 0.13.1

### Patch Changes

- Updated dependencies [01004ef]
  - @schlessera/brain@0.13.1

## 0.13.0

### Patch Changes

- Updated dependencies [a4eb4d0]
- Updated dependencies [fc5c897]
- Updated dependencies [2be49b8]
  - @schlessera/brain@0.13.0

## 0.12.1

### Patch Changes

- be0a624: Correct the image-model capability strings so they say what the evidence says.

  `evidence.ts` retracted two vendor-sourced claims and fixed routing accordingly,
  but the user-facing half was left behind: `brain image models` still printed
  "Nano Banana Pro — strongest text rendering, 5-character consistency", and the
  `strongTextRendering` flag still marked every Gemini model true and both OpenAI
  models false. Anyone reading the command output got the retracted version.

  - The `strongTextRendering` flag now carries the measured direction —
    `gpt-image-2` true, every Gemini model false. It fed only `strongestFirst()`,
    which already reached the same order by price within a provider, so no routing
    decision changes.
  - Model summaries state each model's actual role: `gpt-image-2` the default that
    leads the arenas, `gpt-image-1.5` the transparency-only fallback,
    `gemini-3-pro-image` a fallback that scores below Flash at twice the price,
    `gemini-3.1-flash-lite-image` the `--draft` tier.
  - `tests/providers.test.ts` guards both, so a retracted claim cannot re-enter the
    copy while routing stays correct.
  - @schlessera/brain@0.12.1

## 0.12.0

### Minor Changes

- 45e2008: Route on measured evidence instead of vendor documentation, and stop asking

  The router's tie-break was "no vendor publishes a head-to-head, so ask the
  user". That is true of vendors and false of the field: public preference arenas
  carry millions of votes, and checking them overturned two rules this module
  shipped with.

  - **In-image text routed to Gemini. That was backwards.** The rule reasoned
    from documentation — Google documents text rendering as a strength, OpenAI
    documents nothing — but vendor silence is not weakness. arena.ai has a
    dedicated text-rendering board and `gpt-image-2` leads it by ~130 Elo, its
    widest category margin.
  - **Character consistency claimed a Gemini win it cannot support.** No
    independent benchmark for identity preservation exists, and Google's own
    model card scores character editing as a tie inside the error bars. The rule
    now narrows to models that document the capability and lets the default
    decide, rather than asserting a winner.
  - **Ambiguity now resolves.** A request with no capability signal takes the
    highest-ranked available model and says so, instead of stopping to ask.
    `preferredModels` in the module config overrides it.
  - **The Gemini default is Flash, not Pro.** Pro costs twice as much and scores
    below Flash on both arenas. Price was being used as a proxy for quality; it
    is not one.
  - **`--draft` now names its model** rather than searching for the cheapest
    survivor: a quick throwaway illustration is `gemini-3.1-flash-lite-image` at
    about $0.03, because "cheapest thing that happens to fit" and "good quick
    sketch" are not the same question.

  The shipped policy is three named cases — quality to `gpt-image-2`,
  transparency to `gpt-image-1.5`, throwaway work to
  `gemini-3.1-flash-lite-image` — with everything else as fallback only.

  The ordering, its sources, its as-of date, and the claims that did NOT survive
  checking all live in `src/evidence.ts` — including the widely-repeated "Nano
  Banana Pro beats GPT-Image on text rendering", which is Google's own eval
  against GPT-Image **1**, five months before gpt-image-2 existed.

### Patch Changes

- 4281c59: Fix three things a real session on a phone turned up

  - **Images written into the brain did not display in chat.** The markdown
    renderer overrode headings, code and links but not `img`, so
    `![](assets/images/x.png)` resolved against the app origin and 404'd — the
    bytes are served by the files API. Repo-relative sources are now rewritten to
    that endpoint; `data:` URIs and absolute URLs pass through untouched.
  - **Scratch files had nowhere to go.** `brain render` and `brain image` refused
    any path outside the repo, which pushed intermediates — an HTML file that
    exists to be rendered two seconds later — into a knowledge base as git noise.
    Both now also accept paths under the system temp directory, report them
    absolute, and say that a file written there is not viewable in a UI. Anywhere
    else is still refused: this is scratch space, not free rein.
  - **The generate-pdf skill refused documents over 400 KB**, citing a file-viewer
    download limit that does not exist. The real ceiling is the file server's
    (10 MB, both the preview and raw paths); below that, size is a judgement call
    about the reader's connection. The skill no longer refuses to produce a
    document for being over an invented figure.

  Also corrects a comment on `FILE_SIZE_CAP_BYTES` claiming the `?raw=1` path was
  unbounded. It is not — `resolveForRaw` enforces the same cap, which is why
  raising it to 10 MB mattered for images and PDFs in the viewer too.

- Updated dependencies [4281c59]
  - @schlessera/brain@0.12.0

## 0.11.0

### Minor Changes

- bf7aaf7: New module: image generation and editing, routed by capability

  Adds `brain image` and an `image-gen` skill. Two providers over plain `fetch`
  — no vendor SDKs, because the deployment container has bun and nothing else.

  Routing is capability-driven rather than a configured default. A mask, a
  transparent background, PNG output or an exact pixel size can only be served by
  OpenAI; in-image text, character consistency and large reference sets are
  documented Gemini strengths. Where nothing in the request settles it, the
  command stops and asks instead of guessing — no vendor benchmark decides
  general image quality, and guessing spends real money. Quality is the default
  bias; cost is always reported, `--draft` opts into the cheapest fit, and
  `--dry-run` prices a decision without spending.

  `--aspect` and `--resolution` work on every model: Gemini takes its ten fixed
  ratios and resolution buckets directly, while OpenAI, which has no aspect
  parameter, gets the ratio converted to exact pixels on its 16-pixel grid.

  Three things in the capability table came from calling the APIs rather than
  reading their docs, via the opt-in live suite
  (`BRAIN_IMAGES_LIVE=1`, ~$0.35, never in CI):

  - every Gemini image model rejects `image/png` and serves JPEG only
  - Gemini returns image bytes inside `steps[].content[]`, not the `output_image`
    field the Interactions API reference documents
  - `gpt-image-1.5` rejects the custom sizes `gpt-image-2` accepts, taking only
    1024x1024, 1536x1024 and 1024x1536

### Patch Changes

- @schlessera/brain@0.11.0
