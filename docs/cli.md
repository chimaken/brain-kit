# CLI Reference — `brain`

Runs under Bun. Installed as the `brain` bin by `@schlessera/brain`; `brain setup`
symlinks it into `~/.local/bin`. Output is JSON when stdout is not a TTY;
`--json` / `--human` force either mode. Default exit codes: `0` success, `1`
usage error, `2` internal failure. Validation, sync and evaluation have the
additional outcomes described below. The `--json` envelope shapes marked ⚖ are part of
the [integration contract](integration-contract.md). `brain --version` prints
the installed `@schlessera/brain` version.

Commands finish stdout and stderr writes before exiting, including large piped
responses. A slow consumer delays completion until those writes finish; unrelated
provider sockets and timers do not keep a finished command alive.

This reference follows `main`. Check your installed version and its changelog
before using additions marked 0.40.0; those are absent from the published
0.39.0 packages. The [quickstart](quickstart.md) uses the published template.

```
Usage: brain <command> [args] [flags]
```

## Content commands

| Command | Does | Notes |
|---|---|---|
| `add "text"` | Quick capture: classify (heuristics + your classifier hints), title, tag, file into the taxonomy, reindex | ordinary capture supports `--type/--title/--tags`; without `--type`, a content first line matching an indexed `appendMatch` document's title can append to it; `--smart` delegates only content to the configured agent runner and does not forward those flags |
| `read <path>` | Print a document | |
| `list` | List/browse documents | `--type/--tag/--status`, `--json` = bare array |
| `process` | Assimilate an inbox note into proper brain content | uses the configured completions provider; degrades keyless |
| `archive <path>` | Set `status: archived`, move per convention, reindex | Refuses an occupied archive destination before modifying the source |
| `render <path\|->` | Render a document to PDF, PNG, or standalone HTML | `--format pdf\|png\|html` (default pdf), `--out`, `--scratch` (into `.brain/scratch/`, the default for stdin), `--as markdown\|html`, `--title`, `--no-running-title`, `--width`, repeatable `--allow-host`; frontmatter is stripped; `{input, output, format, bytes, pages, title, allowHosts, warnings}` (`pages` is `null` unless PDF). `--kind list`, `--kind <kind> --scaffold` and `--blocks [name…]` print the document kinds, a kind's skeleton and the component snippets instead of rendering |

### Rendering

`--scratch` writes transient output into `.brain/scratch/`, which stays hidden
from normal file-tree browsing. Link the exact repo-relative `output` path
returned by the command, including its leading dot, in chat to open the preview
or download the file. Scratch files are never committed and remain subject to
the scratch prune policy.

`brain render` wraps content in the same document shell the UI's `/api/render`
uses ([`@schlessera/brain-render-template`](../packages/render-template)), so a
page shared from the app and a PDF produced here are identical for identical
input. The output path must stay inside the brain root, and defaults to the
input path with the format's extension.

PDF and PNG drive a headless browser through the optional
[`@schlessera/brain-render-puppeteer`](../packages/ui-render-puppeteer); install
it in the brain repo (`bun add @schlessera/brain-render-puppeteer`) and have
Chrome available. Without it the command explains what is missing and
`--format html` still works.

The page resolves no hostname by default, so remote images become a visible
`[alt — not embedded]` placeholder. `--allow-host <host>` opens specific image
hosts over `http:` and `https:`; `data:` URIs always render. Each value must be
a plain host name or IP address. A wildcard, comma, space, scheme, port or path
is a usage error before anything renders, because each host becomes one
exception in the renderer's DNS blackhole.

The shell's stylesheet lays a PDF out as full-bleed A4, with the title and
"2 / 5" in the footer from page 2, and styles plain markdown into a finished
document. A designed document is composed from its components, never from CSS:
`brain render --kind list` names the kinds (itinerary, brief, report, how-to,
comparison, invoice, invitation, note), `--kind <kind> --scaffold` prints a
kind's skeleton to fill in, and `--blocks` prints every component's snippet.
The three print text and take no input path; `--kind list` follows the usual
JSON rule. A complete HTML document is not wrapped: the stylesheet is injected
into its `<head>` under the author's own rules, and `<meta name="brain-render"
content="bare">` opts out.

Every render is checked for what would come out wrong: a component class that
does not exist, an opener that is not first, a remote image or a stylesheet
that cannot load, a script, a placeholder left from a skeleton, a link to `#`.
The findings are printed and listed in `warnings`; `pages` counts the PDF's
pages. The `generate-pdf` skill treats zero warnings as done.

To use `chrome-headless-shell`, point `PUPPETEER_EXECUTABLE_PATH` at its
executable. Measure rendering time on your own documents and machine.

### Geo operations

`brain geo` shares the concrete geo implementation used by SDK/travel consumers.
It needs no index. All coordinate arguments are **latitude,longitude**; map bounds
are **west,south,east,north**. Services use [canonical geo config](configuration.md#geo)
and remain off until configured. Public eligibility is explicit; review the
[Nominatim policy](https://operations.osmfoundation.org/policies/nominatim/) and
[FOSSGIS full terms](https://www.fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen/)
before choosing those services. Configured endpoints can replace them without code
changes. The [geo reference](../packages/geo/README.md) details aggregate admission,
cache age/coordinate transfer, dataset capability, fallback and query budgets.

| Command | Result and options |
|---|---|
| `geo geocode "Harbour, Ithaca"` ⚖ | Qualified forward candidates; ambiguity and unknown accuracy remain visible. `--reverse 38.36,20.72` selects reverse lookup instead of a query. |
| `geo route 38.36,20.72 38.37,20.73 --mode foot` ⚖ | Ordered 2–100 stops; explicit `car`, `foot` or `bike` mode. Declared verified prepared dataset, actual service/transfer/fallback, all legs and nullable provider estimates. |
| `geo poi --near 38.36,20.72 --radius-m 100 --tag amenity=cafe` ⚖ | Near a point, or `--along routes/walk.gpx`; exactly one. Radius 1–5,000 m. Repeat `--tag` for exact AND filters; a bare key means presence. Opening-hours strings remain uninterpreted; absence is unknown. |
| `geo track routes/walk.gpx` ⚖ | Recovered GPX summary with exact omissions and usable-section measurements. `--near lat,lon` and/or `--compare other.gpx` require `--tolerance-m`. Comparison optionally accepts `--sample-spacing-m`, reports coverage of the first track relative to the second, and retains both sources/counts. |
| `geo map routes/walk.gpx --no-background --out assets/walk.png` ⚖ | Local vector PNG plus complete source/text evidence. Repeat `--pin lat,lon,label` for stops; labels can contain commas after the coordinates. Optional repeated `--point lat,lon` plus required `--mode` resolves calculated routing first. `--bbox`, `--title`, `--width` (320–2,048, default 1,024); background uses configured vector geometry unless explicitly omitted. |

GPX parsing retains valid zero/polar/repeated coordinates, splits at invalid points
and preserves original gaps/files. Measurements use unsimplified usable sections:
great-circle distance, complete-data three-point-median/3 m ascent/descent, elapsed
time including pauses within sections and excluding gaps. Missing/decreasing times
and incomplete elevations are unknown; moving time stays unavailable. Files do not
prove travel. Nearest distance uses great-circle segment interiors; coverage is
directional and reports its tolerance, sampling method and uncertainty bounds.

Maps preserve every stop/leg in the full legend, including missing routes and
cropped stops. Wide (>5 degrees per axis) or unavailable backgrounds yield a
qualified plain map. Unsupported polar/date-line projection, missing glyphs or
image budgets retain full text/summary/source with a null artifact. Valid source
coordinates are never clamped. Used OSM evidence has visible attribution; pure
imported-track maps make no OSM-background claim. The geo reference describes
projection, scale, font licenses and bounded image/input sizes.

Files/output stay inside the brain through symlink checks. Map output requires an
initialized brain and explicit PNG `--out`; an existing regular file at the chosen
path is replaced. Scratch destinations follow the usual ignored/genuine-directory
rules and are pruned after writing. Read-only geo commands do not create `brain.db`.

Machine output is one JSON document. Geocode/reverse/route/POI preserve the complete
shared service result and add `operation` (plus query/coordinate request for
geocoding and nullable `sourceFile` for along-track POIs). Track adds `operation`,
`omissions`, nullable `nearest` and nullable `comparison` to its full summary. Map
adds `operation` and `artifact: {path,format:"png",bytes} | null` to full map evidence,
omitting binary PNG/SVG contents. The exact types are in the
[integration contract](integration-contract/package-api.md#geo-cli-envelopes).
`--human` prints source, unknowns, partial status, every transfer attempt and
applicable attribution. Exit 0 means a valid result or documented text/plain-map
fallback; exit 1 is usage/input failure; exit 2 is a failed service command, storage
or local-renderer failure. Genuine no-match/no-route is a successful empty result.

Resolve/fetch before document export. Inline the already-created local PNG as a
`data:image/png;base64,...` image in the document, then run `brain render` without
`--allow-host`. The renderer keeps its existing network-denied policy; geo service
lookups belong to the earlier map operation. Retain the map's full text record
when its artifact is null.

## Search + context

| Command | Does | Notes |
|---|---|---|
| `search "q"` ⚖ | Hybrid FTS + vector search | `{results, warnings}`; `--mode fts\|vector\|hybrid`, `--rerank none\|heuristic\|jev` (default: local heuristic; configured provider when `reranker.enabled` is true and available), `--rerank-dry-run` (print the reranker's request to stderr, send nothing), `--chunks` (each result's matching chunks), `--type/--tag/--relevance/--status/--include-archived/--assets-only/--limit`; date filters `--updated-since/--updated-before/--deadline-from/--deadline-to <YYYY-MM-DD>` (inclusive), `--sort score\|updated\|deadline`, `--upcoming` (= `--deadline-from <today> --sort deadline`); degrades to FTS with a warning when embeddings are unavailable, and to the retrieval order with a warning when the reranker does not run |
| `context "q"` ⚖ | Assemble a markdown context block for agent consumption | `--max-tokens N`; `--include <path>` and `--exclude <path>`, repeatable (an exact file, or a folder ending in `/`; an exclusion wins), keep every lane inside the scope and add a `### Coverage` note of what was left out ([scoped context](integration-contract/mcp.md#scoped-context-additive-0450-3644)); includes identity/current-focus canonicals when configured, first as their summary and lead, so a larger budget never holds fewer search hits; each search hit is placed as its snippet, then, with the budget left after every hit is placed, grown in rank order into the whole `##` section its best-matching chunk comes from, read from the file (a hit takes at most 40% of the budget; a longer section is cut at a block boundary; one with no block that fits stays a snippet), or, for a chunk made of whole sections the indexer merged a short one into whose match no single section holds, into every section of that chunk in source order, read from the source lines the index recorded for it, whole or not at all (a piece of a split section keeps its snippet); a hit whose file changed since the last index run keeps its snippet, so no text the index has not seen is shown; budget left after that grows identity and focus towards their whole body, and what is left after that goes to a `### Related` list of the top hits' neighbours (directory `_index.md`, then linked docs), summary lines only |
| `eval` ⚖ | Score a retrieval query set against this brain's index: hit@k, MRR@10 and an oracle row, overall and per class | `--set <file>` (default `evals/retrieval.jsonl`), `--mode fts\|vector\|hybrid\|all` (default hybrid), `--rerank none\|heuristic\|jev` (`meta.reranker` names the judgment reranker; an explicit `jev` flag or environment request while disabled or unavailable refuses the run), `--k 1,3,10` (at most 1000), `--now <ISO date>` (when the set's header does not pin one; selectors and recency use it), `--context` with `--budgets 1000,4000,8000` (also run each query through `brain context` at each budget: answer present, budget used), `--out <file>` (inside the brain; paths resolve against the brain root), `--strict` (refuse when an indexed document quotes the set's queries; without it they are `warnings`), `--lint` (validate the set and report `paraphrase` queries that share a word with an expected document's title, without scoring or the index), `--baseline <file>` (compare per query against a stored run: lost/gained per k and class; `--max-net-loss 2`, `--must-pass <classes>`, `--allow-set-change`; exit `1` when the gate fails, `3` when not comparable), `--redact` (no query text or paths); exits `2` on a usage error (unlike other commands, so `1` is only the gate) and without a score when a validity gate fails (missing set or path, a selector that selects nothing, stale index, a degraded lane). See [evaluating-search.md](evaluating-search.md) |
| `storage inventory` | Bounded metadata inventory of the explicit brain root and approved local Git stores | Requires `BRAIN_ROOT`; hidden/ignored attachments, object deduplication, 200-entry hierarchy pages, qualified allocation/capacity and explicit partial coverage. See the [storage JSON contract](integration-contract/cli.md#storage-inventory-additive-2009). No config evaluation, database open, attachment reads or cleanup. |
| `stats` ⚖ | Corpus counts, health figures and sizes | carries `health` (broken-link rate, embedding coverage, stale/orphan/untagged, the thresholds in force) and `size` (corpus bytes+files, `brain.db` bytes and row counts, free space); stale and orphan mean what `audit` means; an unmeasurable figure is `null`, never `0` — `embeddings` included, which is `null` when a vector table exists but could not be counted (sqlite-vec did not load) and `0` when there is no vector table; warn levels come from the [`stats` config block](configuration.md#stats). Human output prints health above the inventory and caps each breakdown at the top 5 by count plus a `+N more` remainder; `--all` prints every row. `--all` is human-only — `--json` always carries the full, uncapped breakdowns |

## Index + quality

| Command | Does | Notes |
|---|---|---|
| `index` ⚖ | Update the search index (incremental by default) | `--force` full rebuild (with `--embeddings`, a chunk whose embedding text is unchanged reuses its vector when the provider is the same); `--embeddings` runs the embedding pass and embeds only chunks without a vector; `--on-commit` (what the post-commit hook passes) adds that pass only when `hooks.embedOnCommit` is on and a provider is configured. That pass embeds every chunk without a vector, so the first commit after opting in pays for the backlog. If another embeddings run holds the lock, it falls back to the keyword pass, so an edit re-embeds only the chunks whose text changed; a changed embedding provider requires `--embeddings --force` (prints a cost warning, never silently re-embeds); `--forget-cache <path>` discards one document's or asset's cached contexts or description so the next `--embeddings` run generates them again (`{path, forgotten}`); `--compact` rebuilds the vector table from its live rows and `VACUUM`s, reclaiming the slots deleted vectors leave (no provider call, `{compacted, before, after}`) |
| `validate` ⚖ | Config, frontmatter, wiki-link, and index-drift validation | `{ok, issues, errors, warnings}`; exit 1 on error-level issues |
| `audit` ⚖ | Staleness/propagation/index-lag/orphan/type-mismatch/marker/broken-link/repeated-text/duplicate-title audit | `{issues, errors, warnings, infos, mustFix, informational}`; module hygiene checks appended. TODO and VERIFY markers are one `info` finding per document and kind, with `count` and the first three as `examples`; `verification: unverified` in the frontmatter is one `verify` finding on its own. An unresolved wiki-link is a `broken-link` warning, resolved exactly as `validate` resolves it. `mustFix` is errors plus warnings, `informational` is infos. `--fix --json` returns `AuditFixResult[]`: deterministic suggestions with `canAutoFix` and optional `repair: { capability: "registry", path }` for an available registry repair only. It calls no provider, emits no replacement `fix`, applies nothing and grants no execution permission |
| `accept-mtime` | Baseline file mtimes so silent-edit detection stops flagging mechanical edits | |
| `tags` ⚖ | Tag hygiene report: variant groups with a proposed canonical tag, tags that repeat the document's type or directory, alias hits, out-of-vocabulary tags | read-only; reads frontmatter, not the index; configure with [`taxonomy.tags`](configuration.md#taxonomytags). `--apply` migrates the tags: every `aliases` entry and every variant group whose canonical is in `vocabulary` (`--groups`: all of them; `--redundant`: also drop redundant tags; `--only <old>`: one tag; `--dry-run`: report only). It edits only the `tags:` entries on the raw text, never bumps `updated`, reindexes, and accepts the touched files' mtimes. A file edited while it runs is skipped, and `--only` merges only the collisions its own rename causes |
| `hygiene reconcile\|list\|next\|dismiss\|snooze\|resolve\|undo\|check` ⚖ | The content-hygiene log under `context/hygiene/`: `reconcile` refreshes the index, detects issues (audit checks, `brain validate`'s corpus checks, silent edits, index table rows, `--extra` candidates), joins reports of one problem into one finding with a stable ID, its sources and an evidence fingerprint, applies the open/snoozed/dismissed/resolved state machine and writes only the files that change; `list` reads the log; `next` reconciles and selects one open finding by severity, explicit urgency, age and ID with a structured priority reason and end-state counts (informational findings are counted but not shown); `dismiss` and `snooze` record a disposition that holds until its evidence fingerprint changes (or, for a snooze, it comes due). Wiki-link rows use indexed targets, including aliases and configured directory anchors; ambiguous/unresolved rows are skipped | `reconcile --fixed <file>` records the skill's auto-fixes in `last-run.md`; `reconcile --dry-run` writes no log file (the index is still refreshed); `list --state open\|snoozed\|dismissed\|resolved\|kept`; `dismiss <id> --expect-fingerprint <fp> [--reason <text>]`; `snooze <id> --until <date\|date-time> --expect-fingerprint <fp>`. A stale fingerprint is refused with exit `1` and nothing written; `brain validate` still reports what is dismissed. Sections of the log it does not own are kept as written, each file is replaced atomically, and while a check cannot run (a module's check throws, fact-drift cannot read a canonical file) nothing that was not detected again is resolved. `next --finding <id> --dry-run --json` reads the current detected open finding by ID without writing Markdown; counts retain the existing log state. `next --json` exits `1` with a structured configuration blocker before any indexing or log writes when the config is invalid. Since 0.45.0, `next --defer <id>=<fp>,…` skips findings left pending this pass, and `media <delete\|move\|persist\|keep-copy>`, `keep-copy` and `unkeep` are the media review effects hygiene review drives ([contract](integration-contract/cli.md)). See [selection mappings](integration-contract/package-api.md#hygiene-selection-additive-1026). The `content-hygiene` skill orchestrates reconciliation |
| `registry` ⚖ | Regenerate the registry table of every `_index.md` with a `registry:` frontmatter block, from its children's frontmatter, between `<!-- brain:generated:registry -->` markers | `--check` writes nothing and lists stale indexes (exit 1), and is the only form that runs in an uninitialized directory; an index or child that cannot be read or parsed is reported under `invalid` and left as it is; `updated` is bumped only on a file whose table changed; `{indexes, written, stale, invalid}` |
| `maintain` | Routine maintenance sequence: registry tables (as `brain registry`), incremental index, vector compaction (only when fewer than half the vector slots are live), audit snapshot (the same counts as `brain audit`, module hygiene checks included, with its must-fix and informational totals), stats recording (0.40.0+), tag report (counts only), git packing, scratch prune | exit 2 if any step failed (the tag report never fails it), and then stderr's last line names each failed step and the start of its result (`brain maintain: FAILED step(s): git (fatal: …)`, at most about 1,000 characters), so a scheduler that keeps only stderr's tail still records which step failed; the hosting container runs it daily. The git step runs git's non-destructive `loose-objects`, `incremental-repack` and `pack-refs` maintenance tasks when the brain is a git work tree (git's own gc counts loose objects, not bytes, so a content repo's large blobs can stay loose indefinitely); it never deletes a ref or expires a reflog; `--no-git` skips it. A brain with no chat server has no other periodic pass, so schedule it (cron) or the scratch area is pruned only when something writes into it |
| `scratch clean\|prune` | Empty the scratch area (`.brain/scratch/`), or prune unlinked files to 7 days and 1 GB, preserving retained conversation links | `{action, removed: [{path, bytes, reason}], failed: [{path, reason}], bytes, files}`; exit 2 when a file could not be removed; `prune` also reports `{pinned: {files, bytes}, overageBytes, pinError?}` and accepts `--pins-file <path>`; all prune callers honor managed pin data under `.brain/`. Missing/corrupt managed pins suspend deletion (exit 2); pinned overage is reported. `clean` explicitly removes pinned files too. `render`, `image`, `okf export` and the UI's mask tool prune after writing there, and the chat server prunes hourly |
| `briefing` ⚖ | Mechanical daily briefing: deadlines, reviews due, silent edits | no LLM involved; the `/whatsup` skill layers interpretation on top. Opens with a `> **Warning:**` line for each `brain audit` finding about the focus document (review overdue, over its `canonicalPolicy` budget, past-dated lines). Overdue Reviews lists the 5 oldest, then `… and N more (brain audit)`; `--limit-reviews <n>` changes the cap. **Upkeep** always shows the current audit must-fix count (errors plus warnings, including enabled module checks; informational TODO/VERIFY findings do not count). When `context/hygiene/last-run.md` or `open.md` exists, it also gives the last content-hygiene run, its age (`(overdue)` past 10 days) and the number of open entries |

## Graph

| Command | Does | Notes |
|---|---|---|
| `graph compute` ⚖ | Rebuild the derived wiki-link graph tables (metrics, communities, root distances, layout) from the index | `--root <path>` overrides the precomputed root; an override that resolves to nothing is a usage error, not an empty graph |
| `graph export --mode <mode>` ⚖ | Dump one graph view as `{nodes, edges, truncated}` | modes: `clusters` (`--community <n>`, `--no-isolates`), `local` (`--center <path>` required, `--depth 1-3`, `--direction in\|out\|both`), `discovery` (`--root`, `--depth 1-8`, `--direction`), `maintenance` (`--stale-days <n>`; returns orphans/unreachable/broken-links/stale instead of nodes+edges) |
| `graph stats` ⚖ | Node/edge/component counts, communities, root, computed-at | reports "not computed yet" until the first rebuild |

Index warnings (including skipped files and failed enrichment) go to stderr
even with `--json`; stdout retains the existing stats object. A successful
exit can represent a partial index, so automation should retain stderr.

Only one `index --embeddings` run can operate on a database at a time. A
second exits with a retry message before indexing or making paid calls. The
lock releases automatically if the process crashes; its empty
`.brain-index/brain.db.embedding-lock.db` sidecar is disposable and covered by
the template's `.brain-index/` and `brain.db*` ignore rules. Plain `index` runs remain available during
embedding calls. If they change a chunk, its pending embedding is discarded
and a later `index --embeddings` run backfills it.

The graph tables are a derived cache, rebuilt wholesale when inputs change —
unchanged index runs preserve cached metrics and layout. The input fingerprint
includes document metadata, tags, resolved links, the resolved entry root, and
algorithm settings. `--force` always rebuilds. The tables stay empty until the
first index run on schema v8, and `graph compute` exists to rebuild them
without reindexing. The `--json` payloads are listed in
the [integration contract](integration-contract.md).

## OKF interchange

| Command | Does | Notes |
|---|---|---|
| `okf export` ⚖ | Build a deterministic Open Knowledge Format v0.1 bundle from the indexed content scope | defaults to `okf-dist/`; `--include <dir>` and `--exclude <dir>` are repeatable; `--no-assets` omits images/PDFs; review `topLevelDirectories` before sharing |
| `okf check [dir]` ⚖ | Check any OKF bundle for concept and reserved-file conformance | defaults to `okf-dist/`; broken internal links are warnings; exits 1 on conformance errors |

The export output directory must be inside the brain root and excluded from indexing.
A nonempty output directory must carry the exporter's `.brain-okf-export`
ownership marker. Existing bundles created before this safeguard need a new,
empty destination (or you can move the old bundle aside). Do not add a marker
to a directory containing other data: subsequent exports replace its contents.
Repository infrastructure such as `.git`, `.agents`, `scripts`, and `workspaces`
is always rejected, even when excluded from indexing.

`okf-dist` is excluded by default. Wiki-links are resolved against only the exported
file set, so links into excluded domains degrade to plain display text rather than
leaking paths.
Same-document heading links such as `[[#Section one]]` use the heading as their
visible label; an explicit pipe label takes precedence. Heading fragments are
preserved without checking whether the heading exists.

## Onboarding + health

| Command | Does | Notes |
|---|---|---|
| `setup` | Idempotent: install git hooks (`.githooks/` + `core.hooksPath`), sync skills, bin links | run explicitly with `bun run setup` in the template |
| `init --check` | Preflight JSON: bun/git/hooks/config/content dirs/key presence (booleans, never values) | consumed by `/brain-init` Stage 0 |
| `init --default` | Non-interactive minimal brain: `brain.config.json` (dependency-free), core dirs, root `_index.md`, empty sidecars, index + validate | the keyless Tier-0 path; idempotent |
| `doctor` ⚖ | Health battery: runtime, git-hooks (also warns when an installed hook differs from the one the package ships, as after an upgrade; `--fix` or `brain setup` reinstalls them), symlinks, shadowed-commands (a `.claude/commands` file a same-named skill overrides), instructions-weight (always-loaded tokens against `instructions.maxTokens`), config, db (the index in `.brain-index/`), legacy-index (a root-level `brain.db` an earlier release left; `--fix` deletes it after rebuilding the index), legacy-caches (a root-level `.context-cache.jsonl` or `.asset-cache.jsonl` an earlier release left; `--fix`, like any index run, moves every line into `.brain-cache/` and deletes it), embeddings, reranker (activation is off by default; when enabled, the configured provider resolves, its key is present and its model is pinned), mcp, deps, version, privacy (public-remote = loud fail), git-storage (loose objects over 100 MB; a `refs/original/` filter-branch backup, whose removal command is shown as text and never run), tracked-leftovers (committed OS, editor or LaTeX leftovers; the `git rm --cached` command is shown as text and never run), tracked-media (the five largest tracked binaries; warns on a tracked file over `media.maxTrackedBytes`), scratch, cache-merge (the sidecar caches in `.brain-cache/` and `.stats-history.jsonl` carry `merge=union` in `.gitattributes`; `--fix` appends the lines), eval-baseline (a reminder when `evals/baseline.json` was recorded with another version; never fails), search-language (`search.language` against the tokenizer the index was built with), macOS sqlite-vec, google-home (fails when the standalone `brain google` home lies inside or holds a brain repository) | `{checks:[{id,status,detail,fix?}]}`; `--fix` applies auto-fixables |
| `import --stamp <dir>` | Mechanical frontmatter stamping for imports (type note, status draft, title from H1/filename, dates from mtime) | skips files that already have frontmatter |
| `mcp` | Start the stdio MCP server in-process | register this command with an MCP client; see [mcp.md](mcp.md) |

## Skills, modules, config

| Command | Does | Notes |
|---|---|---|
| `skills sync` | Materialize core + module skills into `.agents/skills/`, run emitters | extra emitters via config `skills.emitters` |
| `skills lint` | Lint all skills (agent-agnostic rules) | unparseable SKILL.md frontmatter = error; exit 1 on errors |
| `module list` | Configured + available modules with one-liners | `--json` adds active/dormant state and estimated active context tokens; dormant cron metadata is empty |
| `module settings <name>` | Read or save validated per-module JSON settings | `--set dotted.key=value`, `--stdin` complete overrides, `--revision REV`, `--preview` without writing; `--migrate [--preview]` reviews/applies declared content migration; `--action id` uses saved settings |
| `module lint <name>` | Validate a module: manifest, skills, collisions, configSchema | quality gate for `/new-module` |
| `module enable\|disable <name>` | Reactivate or park a configured workflow, synchronize skills and owned instructions | preserves domain config and content; refuses legacy mixed instruction sections before writes; see [migration](modules.md#instruction-migration) |
| `config check` | Validate config, print effective taxonomy summary | |
| `config get <dotted.path>` | Read a resolved config value | lets skills query module config |
| `sync` ⚖ | `sync run`, then the `/sync` skill only for what needs judgment | In 0.40.0+, machine mode (`--json` or non-TTY stdout) emits one `{run, agent}` result; human mode prints the report and any agent answer. Hands over to a configured runner for unresolved conflicts or `UNKNOWN` leftovers; media alone never starts it (in 0.45.0+, the report counts it as `Media awaiting review: N` for hygiene review). Without an invocation, preserves the run's exit code (`0` complete, `1` failed, `3` needs judgment); a successful agent invocation exits `0`, an agent failure `2`. On 0.39.0, bare sync always prints text; use `sync run --json` for the mechanical envelope |
| `sync run` | The whole sync without an agent: reconcile stashes, `assess --fix`, `commit`, `pull`, `resolve`, `conclude`, `stash`, `push` (up to three re-pulls on a rejected push), `post-sync`, then a report | `status` `complete` (exit 0), `failed` (exit 1) or `needs-judgment` (exit 3: a conflict is left in progress, or a file holds conflict markers; nothing pushed). Media, unknown files and names that only look like secrets are leftovers, never committed; the report counts media in one line and names no media file (0.45.0+). `--json`: `{status, reason?, steps, leftovers: {unresolved, unknown, media, mediaPending, mediaSetAside}, judge, timings, report}`, where each `steps` key holds that verb's envelopes in run order; `mediaPending` and `mediaSetAside` are additive in 0.45.0 ([contract](integration-contract/cli.md)) |
| `sync <verb>` | The steps on their own: `assess [--fix]`, `group`, `commit [--plan \| --plan-file <path>]`, `stash [--dry-run]`, `pull`, `resolve`, `conflicts`, `conclude`, `push`, `post-sync` | grouping is taxonomy-driven. `assess --fix` ignores artifacts and unmistakable secrets (`.env`, `.env.*`, `*.key`, `*.pem`) and holds other secret-shaped names back as `UNKNOWN`. `assess` classes a binary `MEDIA` and a file over `media.maxTrackedBytes` `LARGE`, each with its `bytes`; see [media.md](media.md). `resolve` merges each conflicted file by the strategy in [configuration.md](configuration.md#merge-strategies). `commit` leaves out, and exits 1 for, any file holding conflict markers |

Sync assessment and grouping preserve literal Git paths, including Unicode,
newlines, and rename destinations. Untracked directories are expanded so
sensitive files inside them receive their own classification.

Divergent sync pulls try rebasing unpublished local commits by default and
report `rebased` on success. A stopped rebase is aborted before the existing
merge path runs, keeping conflict stages local as OURS and remote as THEIRS.
[`sync.pull: "merge"`](configuration.md#sync) selects merge-only pulls for
`sync pull`, `sync run` and bare `sync`.

`sync group` groups exact root `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` as
configuration. `sync resolve` leaves conflicts in those exact basenames at
every depth for judgment, preserving the conflicted text and index stages.
Nested files retain their taxonomy grouping and content membership; ordinary
notes, case variants, near-match filenames and clean Git line merges keep their
existing behavior. See [merge strategies](configuration.md#merge-strategies).

Module packages add ONE namespaced top-level command each (`brain jobs …`,
`brain finance …`, `brain image …`, `brain travel …`) — see [modules.md](modules.md).

`brain travel validate --json` checks canonical journey/trip/place formats,
references and relative assets: `{validation: {valid, files, issues}}`.
`brain travel migrate [--dry-run] --json` moves literal legacy speaking party
settings: `{migration: {path, changed, dry_run}}`. Refusals leave configuration
and content unchanged; see the [travel upgrade guide](../packages/module-travel/README.md#upgrade-from-speaking).

`brain travel photo <files> --to <dir> --json` creates reduced, oriented JPEG
copies inside the brain: `{photo: {files, errors}}`. It preserves originals and
existing outputs, strips input metadata, and reports original capture time/GPS
separately. Exit `2` means input failures alongside any successful copies;
argument/output-directory refusals exit `1`. See the [photo guide](../packages/module-travel/README.md#photo-copies)
for exact fields, collision naming, supported inputs and metadata semantics.

See also: [integration-contract.md](integration-contract.md) ·
[quickstart.md](quickstart.md) · [concepts.md](concepts.md)

### Capture collisions and search budgets

Quick capture appends only to a confirmed title match of an `appendMatch` type,
with no explicit type override. Otherwise it creates a new document: occupied
filenames receive numeric suffixes (`c.md`, `c-2.md`, …), Unicode titles retain
their letters, and titles made entirely of punctuation use `untitled`.
An explicit title override must also match before capture appends.

Hybrid search waits up to three seconds for query embedding, then returns
keyword results with a degradation warning. Vector-only search returns an empty
result and warning on timeout. Vector retrieval widens its candidate window
when duplicate chunks or filters leave too few documents, up to 500 chunks;
that bound can still produce fewer documents than `--limit` requests.

## Recorded corpus trends

Stats history (`--record`, `--history`, `--since`), the maintain `stats` step
and trend verdicts are additions in 0.40.0. These flags are unavailable in
published 0.39.0.

Stats JSON includes core-owned `trends` for embedding coverage, broken links
and orphans; `stats --history --json` and maintain's `stats` step carry the
same evidence. Human stats attaches each comparison to its health figure;
maintain and briefing print warning explanations only. The PWA merges
current-value and trend evidence for the same metric in one notice.

Compare seven UTC calendar days ending today with the preceding seven, using
ordinary medians and at least three valid daily observations in each.
The latest observation used must be within 48 hours; the earlier observations
still supply the two comparison windows. Gaps and unknown values are never zero.
Coverage warns for a fall of at least 0.05 below the configured floor;
broken links require rate rise at least 0.01, paired count rise at least 3,
and recent rate above the ceiling. Orphans require at least 5 more and a
relative rise of at least 20%; a zero baseline uses the absolute gate alone.
Floor/ceiling equality does not trigger those strict guards. Initial rules
are uncalibrated and describe movement, not its cause.

Insufficient, stale or incompatible provenance is explicit in JSON and
creates no new alert. In particular, development 0.39.0 coverage histories
cannot establish which side of the eligibility change they recorded.
Unknown versions are declined until reviewed. `--since` filters chart arrays,
not the comparison windows. Evaluation never writes history; `--record` and
maintain evaluate before their existing recording step. See the
[full trend contract](integration-contract/cli.md#recorded-corpus-trend-verdicts-additive-in-0400)
and [decision](decisions/stats-trends.md).

## External compute

`brain compute` runs a bounded command on a configured
[compute provider instance](configuration.md#compute) instead of this
machine. Nothing runs remotely unless `--provider` names an instance; there is
no default, and ordinary commands are never redirected. Without a `compute`
key in `brain.config` every verb except `health` refuses with
`compute_disabled`.

```sh
brain compute health
brain compute plan --provider ithaca-host --source notes/raft.md --lease 600 -- bun test
brain compute run --provider ithaca-host --source notes/raft.md --artifact out/report.txt:65536 -- bun test
brain compute run --provider ithaca-host --detach -- bun run build
brain compute status cj_...
brain compute collect cj_...
brain compute cancel cj_...
```

`plan` shows what a run would upload, the lease and the cost estimate
without doing anything; an estimate of `null` means unknown, never free. Only
the files named with `--source` leave the machine, checked against the
governance policy's provider rules with the instance id as recipient.
`--env NAME=VALUE` passes non-secret values only: credential-shaped names are
refused, and values are recorded with the job and may be kept in the
provider's own command history. Collected artifacts are stored with their
sha256 in the compute state directory, outside the brain.

`run` waits for the job by default and prints its final state, exit, cleanup
fact and cost; Ctrl-C cancels the job, even while it is still starting, and
reports whether the sandbox was released. A second Ctrl-C leaves at once
(exit `130`, or `143` for a second SIGTERM) and names the job to cancel.
`--detach` returns once the command has started. Exit `1` is a usage error or
a refusal (nothing was allocated), exit `2` a job whose cleanup was not
confirmed (run `brain compute reconcile`), and exit `3` a job that ended
other than `succeeded`. Job ids belong to the operating-system user that
started them from the CLI; jobs started through the MCP tools are separate.
Human output shows control characters from the provider or the remote
command (other than newline and tab) as `\xHH` escapes, so collected output
cannot drive the terminal; `--json` keeps the bytes.
Operators can run `brain compute reconcile` to settle jobs a dead process left
behind, and `brain compute abandon JOB --confirm` to accept an unresolved
`uncertain` outcome. The `/external-compute` skill guides an agent through the
same steps. See the [JSON and exit-code contract](integration-contract/cli.md#external-compute-additive-0450-3107)
and [writing a provider](extending/compute-providers.md).

## Apify

`brain apify` discovers, inspects and runs Apify Actors, the same ten
operations the `brain_apify_*` MCP tools and the chat UI use. Apify is paid
remote extraction, not web search, and it is off until
`context/policies/governance.md` sets `apify.enabled: true`
([policy fields](supported-inputs.md#governance-policy)).

| Command | Does | Notes |
|---|---|---|
| `apify approvals` | List remembered Actors | reusable `candidate` references let this session inspect them without another catalog search |
| `apify availability [actor-id]` / `revoke <actor-id>` | Check readiness or revoke an Actor approval | readiness consumes no approval; revocation applies to later runs |
| `apify discover <words…>` | Search the Actor catalog | sends only the words; `--limit N` (1–10) |
| `apify inspect <candidate>` | One Actor's exact build, input schema, price and whether it can run here | everything returned is untrusted remote text |
| `apify prepare <candidate> --input <json> --max-charge-usd <usd>` | Prepare one run | starts and spends nothing |
| `apify run <proposal>` | Run a proposal once | needs a remembered Actor approval: nothing is asked on the terminal |
| `apify status <run>` / `results <run>` / `abort <run>` | Follow a run you started | `results` pages with `--cursor`, `--limit` (1–100) |
| `apify account [confirm <account-id>]` | The bound account; confirm a changed one | never prints the token |

The process needs `APIFY_TOKEN` and `BRAIN_APIFY_LEDGER`, the absolute path of
the ledger the UI server uses, so both share the account's day limit. Without
the ledger every operation refuses. `--session <name>` keeps your references
apart from another session's (default `default`). Each operation prints one
`{ ok, operation, data }` or `{ ok: false, operation, error }` envelope and
exits `0` or `1` ([the contract](integration-contract/cli.md#apify-operations-additive-0450-3162)).

An agent checks remembered Actors first and inspects likely matches to confirm
fit. When none fits, it compares the best 3–5 suitable new Actors (or two if
only two fit) and waits for your choice. The comparison explains identity,
fit, available pricing and limitations. Picking one does not approve its
execution; the normal Actor approval follows in chat. A suitable remembered
approval can be reused across sessions, subject to current policy and budgets.

## Google

`brain google` connects one Google account and reads Gmail through the same
policy, hidden-label checks and projections as the hosted tools. Under the
policy's `google.standalone.reversible: allow` it also archives, marks, stars
and labels messages and creates plain-text drafts, card-less, with each
change's inverse kept in `BRAIN_GOOGLE_LEDGER`.

| Command | Behavior |
|---|---|
| `google status` | Local policy, home and token-file checks, connected identity and granted scopes, and whether they hold the Gmail write scope; warns on broader scopes; reports a definite revocation's cause |
| `google connect [address] [--credentials FILE] [--remote [--auth-url URL]] [--write]` | OAuth PKCE connect, read-only; `--write` also asks for the Gmail write scope every Gmail write needs |
| `google disconnect [--yes]` | Revokes the grant at Google and deletes the home's Google files and the account's undo records in `BRAIN_GOOGLE_LEDGER`, after confirmation; refuses a host home |
| `google gmail search <query…>` | One page of threads; accepts `--view structured\|content` and `--limit` (default 10, maximum 25) |
| `google gmail read thread\|message\|draft <id>` | Reads one target; accepts `--view structured\|content` |
| `google gmail labels` | Structured labels, with hidden labels omitted |
| `google gmail modify <message-id…> [--add LABELS] [--remove LABELS]` | Changes INBOX, UNREAD, STARRED or user labels by id, one message at a time; a run that stops at a failed message says which changed |
| `google gmail draft create --to ADDRESS --subject TEXT --body TEXT` | Creates a plain-text draft and prints its id and fingerprint |
| `google gmail draft update\|reply …`, `google gmail send`, `trash` | Refuse: a draft update and a reply need a hosted conversation, and send and trash always need the owner's card there, so each refuses before any credential, ledger or request |

With `--json`, each command prints one `{ ok, operation, data }` or
`{ ok: false, operation, error }` envelope; a Gmail write's refusal may add
`partial` (the messages a modify changed before it stopped) or `draft_id` (a
draft Google created that could not be verified). Without it, successes print their
data and refusals print their message on stderr. Commands exit `0` or `1`
([the contract](integration-contract/cli.md#google-commands-additive-0460-4208)).
Human and JSON output escape terminal controls, including C1, formatting and
Unicode line separators. JSON escapes preserve the values after parsing.

**Connect.** Bring your own Desktop OAuth client JSON from Google Cloud,
created in personal mode and flagged “Use this client for an AI-powered agent”.
Pass it with `--credentials FILE`; a reconnect can reuse the client from an
existing token record that opens. The address defaults to `google.account` in
the governance policy. Connect prints an authorization URL on stderr without
launching a browser. Open it to consent to Gmail read-only plus `openid` and
`email`. With `--write` it also asks for
`https://www.googleapis.com/auth/gmail.modify`, the one scope every Gmail write
tool accepts; it allows no permanent delete. An invalid address answers `invalid_input` / `account_invalid`. The returned identity must match the requested address; a refusal names both addresses so the policy can be corrected. A grant
missing a requested scope (`scopes_missing`, naming it) or broader than the
requested set (`scopes_broader`) refuses without storing a token, so a
`--write` grant without the write scope stores nothing. Calendar's three read
scopes join when the Calendar increment enables its policy service.

A Gmail write needs a connection made with `--write`. On a read-only
connection, `brain google gmail modify` and `gmail draft create`, and every
hosted Gmail write tool, refuse `unavailable` / `write_scope_missing` before
any ledger entry, card or Google request; the message says to run
`brain google connect --write`. `brain google` checks the scope when the write
starts and reads the connection again once it holds the write lock: a
disconnect or a reconnect while it waited for the lock refuses
`disconnected` or `connection_changed` before anything is sent or recorded,
and a reconnect after that does not stop it; the host reads the
account again after recording and before sending (see the integration
contract).
Reads work on either connection, and status reports the grant's state as
`scopes.write`.

For a remote shell, `connect --remote` prints the URL and saves an encrypted,
mode-0600 attempt for ten minutes. Finish with the same command plus
`--auth-url 'http://127.0.0.1:PORT/?state=…&code=…'`, pasting
the redirected URL even if the browser could not reach that loopback address.
A URL pasted with shell escapes, such as the backslash zsh's paste helpers put
before `?`, `=` and `&`, is accepted. Reading the URL with `read -r url` and
passing `--auth-url "$url"` avoids the escaping altogether.
An attempt started with `--write` must be finished with `--write`: a finish
that asks for another scope set refuses `pending_changed`. An attempt is
single-use, including refusals.

A completed connect publishes a new connection generation beside the sealed
token, including when reconnecting the same account. A running host reads that
generation and the token's stored identity on its next call: cached label names
are reloaded and earlier search cursors refuse `unavailable` /
`connection_changed`, telling the model to search again without the cursor.
Starting a pending remote attempt does not change the generation. Before token
publication, connect replaces the old generation with an invalid `connecting`
marker; a failed token or generation publication leaves it there, so the host
cannot reuse earlier cache state, and Google stays closed: until a connect
completes, `brain google status` and the host report `connect_incomplete` and
no read reaches Google, whichever token the home holds. A missing marker uses
a stable legacy generation: homes connected before this change retain caching
and pagination, bound to the token's stored identity, until their next
completed connect. Any other unreadable, malformed, symlinked or oversized
marker keeps fresh reads available but reloads the MCP catalog and labels on
every call and offers no cursor. The host warns once on entering that state,
naming `brain google connect` as the repair. Completing connect restores caching and pagination without a
server restart. When the host observes changed keys or a missing token, it drops
the previous account's page tokens immediately.
The host never writes the generation file; only the owner's disconnect removes it. Replacing a token file by hand is
unsupported: restart the server or wait for the five-minute label cache and
30-minute cursor lifetime to expire.

**Disconnect.** `brain google disconnect` asks Google to revoke the stored
grant, then deletes the token file and every other Google file in the home:
the connection generation, a pending remote attempt, a recorded revocation and
leftovers of interrupted writes. It deletes them even when Google cannot be
reached or refuses; the answer then says `revocation_failed` and names the
page where you remove brain-kit's access by hand. Before it runs, it lists the
account and those files on the controlling terminal and asks you to type
`yes`. `--yes` skips the question for scripts; without a terminal and without
`--yes` it refuses and changes nothing. Before it revokes, it records the
disconnect in the home (`disconnect.json`, content-free), which it keeps:
until you connect again, `brain google status` reports `disconnected` and
every read refuses without contacting Google, even if the token file could
not be deleted. Connect removes it last, once the new token and connection
generation are in place, so a connect that fails part-way leaves Google closed
until the next one completes. The answer's `intent` says whether that record
was written; when it was not, the disconnect is `partial`. With
`BRAIN_GOOGLE_LEDGER` set, it then deletes the account's undo records that
`brain google gmail modify` and `draft create` kept there, an unknown one
included, and lists that store in its answer's `stores`; one it cannot empty
makes the disconnect `partial`, and running it again finishes it. It takes
those writes' lock first, so a write still running finishes before its record
goes, and a write that takes the lock after it refuses.
It cannot reach copies a model provider holds, backups, exports, notes and
their git history, or output you saved from `brain google`. It exits `1`
unless everything finished.

A host home (`BRAIN_UI_GOOGLE_HOME` set) is refused with `host_home`: the
server holds chats and stores this command cannot reach. `brain google gmail
modify` and `draft create` refuse it the same way, before anything is sent or
recorded: an undo record they kept through the server's home would be out of
reach of both disconnects. Make those changes in a hosted conversation, or
through a standalone home. Disconnect the host
through the server's disconnect action (`POST /api/google/disconnect`, after
`GET /api/google/disconnect` lists what it will do), which also deletes every
chat marked as holding Google data unless you keep it; a kept chat still holds
its Google data ([the action](integration-contract/http.md#google-disconnect)).
The server records its disconnect in its home the same way, so `brain google`
run against the host's home refuses `disconnected` too, and the server stays
disconnected across restarts until `brain google connect` completes.

**Revocation.** When Google refuses to refresh the stored grant because access
was revoked, including the refresh an expired or revoked token's HTTP 401 sets
off, the account is restricted: no Google call runs with that grant, and the
data stays until you disconnect. The refusal is recorded beside the token file,
so it survives a restart, and `brain google status` and the host's status
report it as `revoked` with its cause. Connecting again clears it. A kept
record that cannot be read restricts too, but it proves nothing about the grant
at Google, so `brain google disconnect` still revokes the grant then.

**Reads.** The default view is `content`; `structured` withholds mail text.
Google's approval requests and display choices appear on the controlling
terminal; without one the CLI declines, without retry. Prompts are serialized
and decline after five minutes without an answer. Message lines are preserved
and untrusted terminal controls are escaped. A search's own thread reads are
answered Allow once and each prints an answered line on the controlling
terminal only. Without a terminal, these automatic answers print nothing.
Standalone has no session taint or remembered grants. Search returns one page
with `next_cursor: null`; `--cursor` refuses because host cursors belong to a
conversation in server memory. Narrow the query or change `--limit`.

**Standalone boundary.** A local agent with shell access runs as you and can
read your token store and its key. Policy applies only to calls through
`brain google`. The home is `BRAIN_GOOGLE_HOME`, by default
`$XDG_DATA_HOME/brain/google` or `~/.local/share/brain/google`.
`BRAIN_UI_GOOGLE_HOME`, when set, takes precedence for all commands. Set
`BRAIN_GOOGLE_TOKEN_KEY` for standalone, or `BRAIN_UI_GOOGLE_TOKEN_KEY` for the
host home: at least 32 characters. For a standalone home, generate a key with
`openssl rand -base64 32`. For a host home, run connect with the same
`BRAIN_UI_GOOGLE_TOKEN_KEY` the server runs with; a different key makes the
server report `token_key_mismatch`. Connect creates a missing standalone home
with mode 0700. A host home must already exist before the server boots; connect
refuses to create it. Connect writes an encrypted,
mode-0600 token file. No OS keyring is used. Status never contacts Google;
it reports an identity mismatch as `account_mismatch`, and reads refuse it.
For a host home, status explicitly reports `hostCheck: "not_checked"`: the CLI
checks placement and permissions, while only the server can check its worker
masks, mounts, temp areas and boot-time home identity. The server fixes its
worker masks and the home's identity at boot and checks the home's placement on
every use, so its own status is authoritative for a host home.

The home must lie outside every brain repository (`brain doctor` fails
otherwise), be private to you, and sit below directories only you or root can
change (a sticky directory such as `/tmp` counts). In a user namespace that
does not map root, root's directories show the kernel's overflow uid, which
also stands for other unmapped users. The placement check refuses this
uncertain ownership and reports the uid. Set `BRAIN_GOOGLE_ROOT_UID` to that
uid only where you know it is root; directories it owns above the home then
count as root's.

## Queue intake on a UI server

`brain queue add --server https://example.org --key odysseus-route-1
--credential-file ./queue-credential.json --text "Plan Odysseus's route" --json`
queues a durable triage item without filing content. Keep the same key when
retrying: the server returns the same item for identical content and rejects
reuse for different content. `brain add` remains the content-capture command.

Use the existing signed principal cookie in a private (0600) JSON credential
file: `{ "server": "https://example.org", "cookie": "SIGNED_PRINCIPAL_COOKIE_VALUE" }`.
Its origin must match `--server`; redirects never forward it. Password mode
requires a usable owner or delegated cookie. Other authentication modes retain
the server's existing authority; omitting the credential file sends no cookie.
Only loopback supports plain HTTP. `--title`, `--text` and `--url` carry input;
at least one is required. The command needs no local index or brain config.
See the [exact JSON and error contract](integration-contract/cli.md#durable-share-and-cli-intake-additive-679)
and [HTTP intake contract](http-api.md#authenticated-cli-intake-additive-679).

## Scheduled tasks on a UI server

`brain schedule` manages scheduled tasks stored by a UI host. Creating one
never runs it: execution waits for the host's Queue runtime and its
enablement gate, so every task currently reports `dispatch_disabled`.

```sh
brain schedule add --server https://scheduler.example --credential-file ./operator.json \
  --key ithaca-review-01 --prompt "Read notes/ithaca.md and report outstanding checks." \
  --cron "0 7 * * 1-5" --time-zone Europe/Athens --scope-file ./scope.json --approve --json
brain schedule list --server https://scheduler.example --credential-file ./operator.json --json
brain schedule due --server https://scheduler.example --credential-file ./operator.json --json
brain schedule cancel task_ithaca_review --key ithaca-cancel-01 --server https://scheduler.example --credential-file ./operator.json --json
brain schedule reconcile task_ithaca_review --key ithaca-reopen-01 --server https://scheduler.example --credential-file ./operator.json --json
```

`add` takes exactly one of `--at` (a future ISO instant with `Z` or an offset)
and `--cron` (five numeric fields; `--end-at` is allowed only here). The scope
file names the exact tools, inputs and target paths the task may use; only
`brain_read` is supported. With `--approve`, the operator reviews the whole
envelope on an interactive terminal and types `approve`. Without a terminal or
that answer nothing is granted, and the command exits 1 with
`approval_required` and the stored proposal ID. A delegated credential can
propose but not approve; after an operator approves, the same `add` command
publishes. Retry any write with the same `--key`.

`list` pages with `--limit`/`--cursor` and filters with `--state` or `--id`;
cancelled tasks stay listed. `due` is read-only. `cancel` stops future and
unstarted work; it never stops or undoes an attempt that already started.
`reconcile` is the operator's answer to a task paused as `restore_pending`
(after an operational restore) or `unknown_effect` (an attempt that may have
acted without recording it). It shows the task and its last occurrence on an
interactive terminal and reopens the task only when the operator types
`reopen`; without a terminal it exits 1 with `approval_required`. A delegated
credential cannot reconcile. Reopening never replays the unknown occurrence,
and a one-off with nothing left to run ends `expired`.
The credential file and transport rules are the same as `brain queue`'s.
See the [schedule contract](integration-contract/package-api.md#scheduled-tasks-additive-914).


### Preview and confirm a hygiene repair

For opted-in propagation automation, `brain hygiene propagation --dry-run --json`
shows the actual source diffs, typed JEV answers and threshold sensitivity. It
may call the provider but writes no Markdown. Without `--dry-run`, it records
separate freshness judgments; source/derivative content and dates stay unchanged.
The normal reconcile/next paths use matching receipts automatically. All
non-current, uncertain, below-floor and unavailable cases remain reviewable.
See [configuration](configuration.md#hygienepropagation) for owner opt-in,
confidence presets, extra veto-only questions and hosted scheduling. This is
separate from applying a bounded content repair below.

Use `brain hygiene next --json` to discover the selected finding's complete
`handlers` array, including each choice's input schema, effect and post-check.
Broken links offer a note picker and text-only choice, plus a suggestion only
when exactly one deterministic match exists. Required fields expose the
configured type enum, string, date or string-array schema; unsupported findings
expose a manual descriptor with file, line and explanation. The legacy
`finding.handler: "manual"` remains for compatibility. Discovery does not apply
a repair or disposition; `next` retains its existing indexing/reconciliation.

Use the finding's ID and fingerprint to preview a supported bounded repair.
For example, remove a broken link while
keeping its display text:

```sh
brain hygiene resolve <id> --handler link-text --input null --expect-fingerprint <fp> --dry-run --json
brain hygiene resolve <id> --handler link-text --input null --expect-fingerprint <fp> --expect-preview <previewToken> --json
```

The preview returns exact before/after text and each replacement. `link-note`
accepts a JSON string containing a brain-relative Markdown path;
`link-suggested` is offered only for one deterministic slug/alias/title match.
`required-field` accepts the field's string, taxonomy enum, date or tag array.
Unsupported categories offer a manual edit and `brain hygiene check <id> --json`.
Checking a still-detected finding writes nothing. A successful check resolves
only that finding with `resolved-by: check`.

A failed post-check leaves the effect written and the finding open. Inspect
`brain hygiene undo <undoToken> --dry-run --json`, then explicitly confirm with
`brain hygiene undo <undoToken> --json`. Undo refuses if any file bytes changed.
`brain hygiene check configuration-blocker --json` reports `blocked` or `ready`
even with invalid configuration and never writes. See [the contract](integration-contract/package-api.md#bounded-hygiene-repair-operations-additive-1025)
for inputs, results and the publication limitation.

### Review hygiene findings in Actions

In the chat UI, open **Actions → needs you → Start hygiene review**. The server
uses these same CLI operations to present one finding, its source provenance,
priority reason and exact repair preview. **Pause** preserves the pending Action;
**Resume**, page reload and reconnect return to it. Waiting needs no agent turn
or inference call.

Only a confirmed fix, successful manual recheck, Dismiss or Later moves the
active review forward. A failed post-check keeps the written bytes and offers
a separately confirmed Undo. Dismiss and Later are review dispositions;
`brain validate` continues reporting unresolved errors. **Review complete**
shows the confirmed dispositions and deferred backlog counts. The
[review contract](integration-contract/package-api.md#human-started-hygiene-review-additive-1027)
defines the HTTP operations, durable Action state and check-only restart recovery.

Since 0.45.0, each media file `brain sync` counts as `Media awaiting review: N`
is a finding here, and the sync report never lists the files. Its card offers
*Persist here*, *Move to a final location…*, *Keep a permanent copy…* (for a
conversation-linked scratch file) and *Delete…*, each previewed before
anything is written and undoable from its receipt while the rollback data is
retained, and *Leave pending*, which skips the file for the rest of the pass
and still counts it. The review's count and the next sync's agree after each
choice and after each Undo. [media.md](media.md#what-brain-kit-does-about-it)
says what each choice leaves for the next sync.
