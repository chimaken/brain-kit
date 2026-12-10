/**
 * VISUAL REGRESSION — D10, wave 7.
 *
 * ## Why this exists, in two sentences from this repo's own history
 *
 * `GraphView` rendered a 2px vertical line for an entire wave and **all six of
 * its stories passed** — every element inside it is absolutely positioned, so a
 * shrink-to-fit container collapsed the box to nothing, and percentages of zero
 * are all zero: nothing overflowed, no node escaped, the two edge weights were
 * still distinct, the focus node was still heavier. There was no assertion that
 * could have failed. `LaneChart` drew one continuous run as two butted bars,
 * against the only argument the component makes. Both were found by a person
 * looking at Storybook (`docs/decisions/design-feedback.md` §15).
 *
 * That is the class this file covers and nothing else does: **defects in what
 * was painted, invisible to assertions about props, roles, counts and computed
 * styles.**
 *
 * ## Why it is a separate Vitest project rather than a call inside `play`
 *
 * `toMatchScreenshot` comes from `@vitest/browser`'s `expect.element`, and the
 * `expect` a story imports is `storybook/test`'s, which does not have it.
 * Importing `vitest` into a story would break `storybook dev`, where play
 * functions run in a plain browser with no test runner. So the screenshots live
 * in a second project that imports the **real stories** and renders them through
 * CSF Next's `run()` — the baseline is of the story itself, not of a
 * reimplementation of it that can drift.
 *
 * ## The subjects are curated, and that is a decision
 *
 * There are 536 stories. Snapshotting all of them would produce 536 PNGs that
 * nobody can review and that churn on every spacing change, which is how a
 * visual suite becomes a rubber stamp. The set below is chosen by failure mode:
 *
 *   - **the four assembled screens**, because composition bugs live between
 *     components and no component's own stories can see them — `ScreenBody`
 *     crushing its children showed up as three different components looking
 *     broken;
 *   - **the components that PAINT** rather than lay out text — a graph, a chart,
 *     a map, an orbit, a meter — because their correctness is geometry, and
 *     geometry is what a number-based assertion approximates at best;
 *   - **two dense cards**, `AgentRunCard` and `ApprovalCard`, because they are
 *     where the kit's tone ramps, chips, diffs and button rows all meet;
 *   - **the list question** (`AskUserListCard`, #583), because its one claim
 *     is geometry: thirty rows of chips at 320px, every chip in the same
 *     column on every row, nothing past the edge — and on desktop, six
 *     options beside the label.
 *
 * Adding a subject is cheap and deliberate. Adding all of them is neither.
 *
 * ## Why `.visual.tsx` and not `.test.tsx`
 *
 * The repo's `bun run test` globs `packages/**` for `*.test.ts(x)` and would
 * claim this file, then fail on the first story import: bun's runner has no
 * Vite and cannot resolve `#.storybook/preview`. Two runners, two extensions.
 *
 * ## Determinism
 *
 * Baselines are `-chromium-linux.png` and rendering is NOT reproducible across
 * environments, so both generation and comparison run inside the pinned
 * Playwright image. This is not a precaution: a host-generated baseline compared
 * inside the container did not merely differ, it hung the matcher until the test
 * timed out, so the failure did not even look like a visual diff. `bun run
 * visual` and the CI job both go through `scripts/visual.mjs`, which is one file
 * precisely so the two cannot drift.
 *
 * The fixture world is pinned to a reference date and every time of day is a
 * literal string (`fixtures/README.md`), so nothing here renders a clock.
 *
 * ## `expect(...)`, NOT `expect.element(...)`
 *
 * `expect.element` is `expect.poll` underneath: it retries the assertion until
 * it passes. That is right for "wait for this to appear" and wrong for a
 * screenshot — `run()` has already awaited the render, so there is nothing to
 * wait for, and a screenshot that will never match is simply re-captured until
 * the TEST times out. Measured: a seeded one-component change failed in
 * **15.1 seconds reported as "Test timed out"**, with no mismatch count and no
 * diff image, versus **232ms reported as "408 pixels (ratio 0.01) differ"**
 * naming the expected, actual and diff files. Same defect, same tolerance; the
 * only difference is which `expect` took the assertion.
 */
// `expect.element` is a module augmentation `@vitest/browser` declares on
// `vitest`. Referenced here rather than added to the root tsconfig's `types`,
// which is `["bun"]`: the augmentation belongs to the two files that run in a
// browser, not to every file in the repo.
/// <reference types="@vitest/browser/matchers" />
import { afterAll, beforeAll, expect, test } from "vitest";
import { page, commands } from "vitest/browser";

import * as agentOrbit from "../../stories/agents/AgentOrbit.stories.js";
import * as agentRunCard from "../../stories/agents/AgentRunCard.stories.js";
import * as turnErrorCard from "../../stories/conversation/TurnErrorCard.stories.js";
import * as graphView from "../../stories/agents/GraphView.stories.js";
import * as laneChart from "../../stories/agents/LaneChart.stories.js";
import * as inPrint from "../../stories/blocks/InPrint.stories.js";
import * as mapView from "../../stories/blocks/MapView.stories.js";
import * as placeMap from "../../stories/blocks/PlaceMap.stories.js";
import * as statTiles from "../../stories/blocks/StatTiles.stories.js";
import * as trendChart from "../../stories/blocks/TrendChart.stories.js";
import * as approvalCard from "../../stories/decisions/ApprovalCard.stories.js";
import * as conditionalForm from "../../stories/decisions/AskUserFormCard.stories.js";
import * as rankedQuestion from "../../stories/decisions/AskUserRankCard.stories.js";
import * as questionAndMask from "../../stories/decisions/QuestionAndMask.stories.js";
import * as barList from "../../stories/evidence/BarList.stories.js";
import * as traceSteps from "../../stories/evidence/TraceSteps.stories.js";
import * as untrustedText from "../../stories/evidence/UntrustedText.stories.js";
import * as ghState from "../../stories/github/GitHubStateChip.stories.js";
import * as ghIdentity from "../../stories/github/GitHubIdentity.stories.js";
import * as ghPullRequest from "../../stories/github/GitHubPullRequest.stories.js";
import * as ghIssue from "../../stories/github/GitHubIssue.stories.js";
import * as ghThread from "../../stories/github/GitHubThread.stories.js";
import * as ghCommit from "../../stories/github/GitHubCommitRow.stories.js";
import * as ghResults from "../../stories/github/GitHubResultList.stories.js";
import * as ghDetail from "../../stories/github/GitHubDetailSection.stories.js";
import * as ghWrite from "../../stories/github/GitHubWrite.stories.js";
import * as gmLabels from "../../stories/google/GmailLabels.stories.js";
import * as gmResults from "../../stories/google/GmailResultList.stories.js";
import * as gmThread from "../../stories/google/GmailThread.stories.js";
import * as gmMessage from "../../stories/google/GmailMessage.stories.js";
import * as googleApprovals from "../../stories/google/GoogleApprovalList.stories.js";
import * as googleAllowances from "../../stories/google/GoogleAllowanceList.stories.js";
import * as gReadApproval from "../../stories/google/GoogleReadApprovalCard.stories.js";
import * as gReadAnswered from "../../stories/google/GoogleReadAnsweredLine.stories.js";
import * as gReadGrants from "../../stories/google/GoogleReadGrantList.stories.js";
import * as gUnreadable from "../../stories/google/GoogleUnreadableApprovalCard.stories.js";
import * as gTraining from "../../stories/google/GoogleTrainingWarningCard.stories.js";
import * as gNote from "../../stories/google/GoogleNoteBodyCard.stories.js";
import * as gSettings from "../../stories/google/GoogleSettingsSection.stories.js";
import * as gPolicy from "../../stories/google/GooglePolicyControls.stories.js";
import * as gTrainingList from "../../stories/google/GoogleTrainingConfirmations.stories.js";
import * as gDisconnect from "../../stories/google/GoogleDisconnectFlow.stories.js";
import * as commandPalette from "../../stories/desktop/CommandPalette.stories.js";
import * as sideRail from "../../stories/desktop/SideRail.stories.js";
import * as iconButton from "../../stories/primitives/IconButton.stories.js";
import * as textButton from "../../stories/primitives/TextButton.stories.js";
import * as meter from "../../stories/primitives/Meter.stories.js";
import * as actionsTriage from "../../stories/screens/ActionsTriage.stories.js";
import * as chatAnswer from "../../stories/screens/ChatAnswer.stories.js";
import * as fileViewer from "../../stories/screens/FileViewer.stories.js";
import * as firstRun from "../../stories/screens/FirstRun.stories.js";
import * as morningDigest from "../../stories/screens/MorningDigest.stories.js";
import * as runDetail from "../../stories/screens/RunDetail.stories.js";
import * as weeklyReview from "../../stories/screens/WeeklyReview.stories.js";
import * as discButton from "../../stories/chrome/DiscButton.stories.js";
import * as chatPolicy from "../../stories/chrome/ChatPolicy.stories.js";
import * as suggestionChips from "../../stories/conversation/SuggestionChips.stories.js";

/** What CSF Next hands back: a composed story that renders and plays itself.
 * `run` takes a partial story context, which is how the `theme` global reaches
 * the preview's theme decorator outside Storybook. */
interface ComposedStory {
  run: (context?: { globals?: Record<string, unknown> }) => Promise<void>;
}

/**
 * Two numbers, and they answer different questions.
 *
 * `threshold` is how far apart two colours must be before a pixel counts at
 * all. pixelmatch calls a pixel unchanged while its YIQ distance is under
 * `35215 × threshold²`, so the default of 0.1 is a bar of 352 — and the kit's
 * quiet layer lives under that. Composited over its own theme's surface, the
 * quietest `rgba()` token that paints at all is at 4.3
 * (`button-effect-bg-on-solid`, paper), and 208 token/theme pairs sit between
 * there and the bar — `map-land`'s 6% at 77 among them. At 0.1 a component
 * could lose its tint, its hover veil or its land fill and stay green;
 * `ApprovalCard` without `surface-tint-amber` did (issue #140).
 *
 * 0.01 is a bar of 3.5, chosen from a measurement rather than picked. The noise
 * floor, inside `mcr.microsoft.com/playwright:v1.63.0-noble`: five full runs
 * from empty baselines, compared pairwise (270 image pairs). 26 of the 27
 * subjects came out byte-identical every time; the one that did not,
 * `paints-graph-view-shrink-to-fit`, differed by at most 0.51 in YIQ — one
 * level in each channel — on at most 64 pixels over all ten pairs. So the bar
 * sits seven times above the noise and below the quietest token the kit ships.
 *
 * `includeAA: false` (the default, kept) is not enough on its own: of those 64
 * pixels, 20 were not classed as antialiasing, so at a threshold of 0 they
 * would count. At 0.01 none of them does — every one is under the bar — so
 * the measured noise is absorbed by the threshold, and the ratio below is
 * headroom the measurement never used.
 *
 * `allowedMismatchedPixelRatio` is the count: at 0.1% of a phone screen it is
 * about 240 pixels, a softened glyph edge and nowhere near a moved element or a
 * missing fill. The defects this file was built after — a collapsed box, a run
 * drawn as two bars, a crushed row, a tint gone — are the size of an element
 * (a tint removed from `ApprovalCard` moved 28,141). It is not a bound on
 * everything: a one-pixel seam cut into `LaneChart`'s bar counts a dozen or fewer
 * mismatches, with or without antialiasing, and passes. A defect that small
 * needs an assertion, not a baseline.
 */
const TOLERANCE = {
  comparatorOptions: { threshold: 0.01, allowedMismatchedPixelRatio: 0.001 },
} as const;

/**
 * Every subject is captured at full painted scale (#5291). Vitest fits its
 * iframe into the outer page with a CSS scale, and Playwright's 1280×720 page
 * held the default 414×896 frame at 0.8036. The capture then ended in a partly
 * covered pixel column, which blended with the white page outside in one
 * `browser_determinism` pass and not in the next: 720 pixels apart on every
 * dark screen. The outer page is grown here to hold the frame whole, and
 * `inViewport` and `inTallViewport` grow it for every larger frame, so each
 * edge is a whole pixel. Restored after, as `storage-map.visual.tsx` does, so
 * no later file inherits the size.
 */
let fileFrame: { width: number; height: number };
let fileOuter: { width: number; height: number } | undefined;
beforeAll(async () => {
  fileFrame = { width: innerWidth, height: innerHeight };
  fileOuter = await commands.formViewport(fileFrame.width, fileFrame.height);
  await page.viewport(fileFrame.width, fileFrame.height);
});
// The outer page goes back first, then the frame: Vitest computes the frame's
// scale when the frame is sized, against the outer page of that moment.
afterAll(async () => {
  if (fileOuter) await commands.formViewport(fileOuter.width - 100, fileOuter.height - 120);
  await page.viewport(fileFrame.width, fileFrame.height);
});

/** A scaled frame is refused before it can become a baseline. */
function expectFullScale() {
  expect(
    window.frameElement!.getBoundingClientRect().width,
    "the subject is captured at full painted scale",
  ).toBe(innerWidth);
}

async function looksRight(story: unknown, name: string, globals?: Record<string, unknown>) {
  await (story as ComposedStory).run(globals ? { globals } : undefined);
  expectFullScale();
  await expect(document.body).toMatchScreenshot(name, TOLERANCE);
}

/**
 * The same story on paper. The preview's theme decorator writes `data-theme`
 * on `<html>` from the `theme` global on EVERY render — so setting the
 * attribute by hand is overwritten the moment the story runs, and the first
 * light baselines came out dark for exactly that reason. The global goes in
 * through `run()`'s context instead, and the ground is asserted before the
 * screenshot so a dark "light" baseline can never be written again.
 */
async function looksRightOnPaper(story: unknown, name: string) {
  await (story as ComposedStory).run({ globals: { theme: "light" } });
  expect(getComputedStyle(document.documentElement).colorScheme).toBe("light");
  expect(document.documentElement.dataset.theme).toBe("light");
  expectFullScale();
  await expect(document.body).toMatchScreenshot(`${name}-light`, TOLERANCE);
}

/* ── Print ─────────────────────────────────────────────────────────────────── */
// What a shared PNG or PDF draws (#46): every answer block in the print theme.
// The story pins the theme; the ground is asserted first so a baseline in the
// wrong theme cannot be written, as with paper below.

async function looksRightInPrint(story: unknown, name: string) {
  await (story as ComposedStory).run();
  expect(document.documentElement.dataset.theme).toBe("print");
  expect(getComputedStyle(document.documentElement).colorScheme).toBe("light");
  expect(
    getComputedStyle(document.documentElement).getPropertyValue("--bk-color-canvas").trim(),
  ).toBe("#ffffff");
  expectFullScale();
  await expect(document.body).toMatchScreenshot(name, TOLERANCE);
}

test("print: figures (comparison, stats, trend, table)", async () => {
  await looksRightInPrint(inPrint.Figures, "print-figures");
});

test("print: records (bars, receipt, steps)", async () => {
  await looksRightInPrint(inPrint.Records, "print-records");
});

test("print: events (timeline, schedule)", async () => {
  await looksRightInPrint(inPrint.Events, "print-events");
});

test("print: people (quote, contact)", async () => {
  await looksRightInPrint(inPrint.People, "print-people");
});

/* ── The four assembled screens ───────────────────────────────────────────── */
// Composition, which is the half no component's own stories can see.

test("screen: morning digest", async () => {
  await looksRight(morningDigest.MorningDigest, "screen-morning-digest");
});

test("screen: chat answer", async () => {
  await looksRight(chatAnswer.ChatAnswer, "screen-chat-answer");
});

test("screen: weekly review", async () => {
  await looksRight(weeklyReview.WeeklyReview, "screen-weekly-review");
});

test("screen: run detail", async () => {
  await looksRight(runDetail.RunDetail, "screen-run-detail");
});

/* ── The three after the acceptance set ───────────────────────────────────── */
// The sixth-pass ruling's next three, in its order (§12). Not the gate — the
// four above stay the gate — but composition all the same, and two of them
// carry the kit's widest content: a real diff on the triage list, and a tree
// that has to open inside a 390px frame.

test("screen: actions triage", async () => {
  await looksRight(actionsTriage.ActionsTriage, "screen-actions-triage");
});

test("screen: file viewer", async () => {
  await looksRight(fileViewer.FileViewer, "screen-file-viewer");
});

test("screen: first run", async () => {
  await looksRight(firstRun.FirstRun, "screen-first-run");
});

/* ── The same four, on paper ──────────────────────────────────────────────── */
// The light theme is a value swap and never a layout change (D32) — so the
// light screens are the same subjects, and a light baseline catches the one
// thing the dark one cannot: a token whose paper half is wrong or missing.

test("screen: morning digest, light", async () => {
  await looksRightOnPaper(morningDigest.MorningDigest, "screen-morning-digest");
});

test("screen: chat answer, light", async () => {
  await looksRightOnPaper(chatAnswer.ChatAnswer, "screen-chat-answer");
});

test("screen: weekly review, light", async () => {
  await looksRightOnPaper(weeklyReview.WeeklyReview, "screen-weekly-review");
});

test("screen: run detail, light", async () => {
  await looksRightOnPaper(runDetail.RunDetail, "screen-run-detail");
});

test("screen: actions triage, light", async () => {
  await looksRightOnPaper(actionsTriage.ActionsTriage, "screen-actions-triage");
});

test("screen: file viewer, light", async () => {
  await looksRightOnPaper(fileViewer.FileViewer, "screen-file-viewer");
});

test("screen: first run, light", async () => {
  await looksRightOnPaper(firstRun.FirstRun, "screen-first-run");
});

/* ── The components that paint ────────────────────────────────────────────── */
// Correctness here is geometry, and geometry is what an assertion approximates.

test("paints: graph view", async () => {
  await looksRight(graphView.Default, "paints-graph-view");
});

/**
 * AND THE HAZARD, SEPARATELY — because a baseline only catches what its story
 * renders, which is the same blind spot the accessibility gate has.
 *
 * `GraphView`'s collapse was reintroduced as a test of this suite, and
 * `paints: graph view` above **passed**: `Default` renders inside a stated-width
 * wrapper now, so the shrink-to-fit condition that caused the bug is not on
 * screen. The subject that catches it is the story that reproduces the
 * condition. A visual suite is not a safety net under the stories; it is a
 * second reading of exactly the stories it is pointed at.
 */
test("paints: graph view in a shrink-to-fit container", async () => {
  await looksRight(
    graphView.ItCannotCollapseInAShrinkToFitContainer,
    "paints-graph-view-shrink-to-fit",
  );
});

test("paints: lane chart", async () => {
  await looksRight(laneChart.Default, "paints-lane-chart");
});

/**
 * This subject sees the land fill. `map-land` is 6% alpha, a YIQ distance of 77
 * on the dark ground: at the old default threshold it was invisible, so #48
 * added a second, SVG-only reading of this story at a stricter threshold. At
 * the suite's threshold above, removing the fill fails this subject on its own,
 * so there is one rule and no exception.
 */
test("paints: map view", async () => {
  await looksRight(mapView.Default, "paints-map-view");
});

/* ── Place maps (#44) ──────────────────────────────────────────────────────── */
// The two acceptance cases, at the width a block gets on a 320px phone: eight
// places in one town, and two a continent apart. The stories' play functions
// assert what "legible" measures as (no mark covers another, every place is a
// badge or a cluster member, nothing clipped); the baseline is for what they
// cannot see. Side by side from 560px is the `TwoContinentsWide` story's own
// assertion: this runner's viewport is a phone's.

test("paints: place map, eight places in one town, phone", async () => {
  await looksRight(placeMap.EightInOneTown, "paints-place-map-town");
});

test("paints: place map, eight places in one town, phone, light", async () => {
  await looksRightOnPaper(placeMap.EightInOneTown, "paints-place-map-town");
});

test("paints: place map, two places a continent apart, phone", async () => {
  await looksRight(placeMap.TwoContinents, "paints-place-map-pair");
});

test("paints: place map, no geometry from the route", async () => {
  await looksRight(placeMap.NoGeometry, "paints-place-map-no-geometry");
});

test("paints: agent orbit", async () => {
  await looksRight(agentOrbit.Default, "paints-agent-orbit");
});

test("paints: trend chart", async () => {
  await looksRight(trendChart.Default, "paints-trend-chart");
});

test("paints: bar list", async () => {
  await looksRight(barList.Default, "paints-bar-list");
});

// A label is the record and wraps (#174): what a wrapped row looks like —
// bar and figure on its first line, continuation lines in the label column
// alone — is geometry, so it is a baseline, in both themes.
test("paints: bar list, long labels wrap", async () => {
  await looksRight(barList.LongTaxonomyWraps, "paints-bar-list-long-labels");
});

test("paints: bar list, long labels wrap, on paper", async () => {
  await looksRightOnPaper(barList.LongTaxonomyWraps, "paints-bar-list-long-labels");
});

test("paints: meter, every tone", async () => {
  await looksRight(meter.Tones, "paints-meter-tones");
});

test("paints: stat tiles", async () => {
  await looksRight(statTiles.Default, "paints-stat-tiles");
});

test("paints: trace steps", async () => {
  await looksRight(traceSteps.List, "paints-trace-steps");
});

/* ── Two dense cards ──────────────────────────────────────────────────────── */
// Where the tone ramps, chips, diffs and button rows all meet at once.

test("dense: agent run card", async () => {
  await looksRight(agentRunCard.Default, "dense-agent-run-card");
});

test("dense: approval card", async () => {
  await looksRight(approvalCard.Default, "dense-approval-card");
});

/* ── Palette rows with a reason (#1106) ────────────────────────────────────── */
// A reason that fits stays on the label's line, where the shortcut would be;
// one that does not drops under the label and wraps. The design's default
// (short reasons, chips, shortcuts, a selection) is the one-line half, and the
// long-reason story the two-line half, on both grounds and at a desktop width.

for (const light of [false, true]) {
  for (const [story, name] of [
    [commandPalette.Fallback, "dense-command-palette-default"],
    [commandPalette.LongReasonDropsUnderLabel, "dense-command-palette-long-reason"],
  ] as const) {
    test(`dense: ${name.slice("dense-".length)}${light ? ", on paper" : ""}`, async () => {
      await inViewport(900, 700, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

/* ── The rail with its acts (#944) ─────────────────────────────────────────── */
// D52 §1: the divider, the acts' geometry, a `spends` chip and a reason line
// printed at rest, and All commands in place of the passive cap — expanded
// and collapsed, on both grounds.

for (const light of [false, true]) {
  test(`dense: side rail acts, expanded${light ? ", on paper" : ""}`, async () => {
    await inViewport(900, 600, () =>
      light
        ? looksRightOnPaper(sideRail.ActsAtRest, "dense-side-rail-acts")
        : looksRight(sideRail.ActsAtRest, "dense-side-rail-acts"),
    );
  });
  test(`dense: side rail acts, collapsed${light ? ", on paper" : ""}`, async () => {
    await inViewport(480, 600, () =>
      light
        ? looksRightOnPaper(sideRail.CollapsedActsAtRest, "dense-side-rail-acts-collapsed")
        : looksRight(sideRail.CollapsedActsAtRest, "dense-side-rail-acts-collapsed"),
    );
  });
}

/* ── The list question ────────────────────────────────────────────────────── */
// #583's acceptance criterion is a baseline: thirty items at 320px, with the
// chip grid holding its columns row after row, and the desktop layout where
// the chips move beside the label.
//
// Each runs in a viewport tall enough to hold the WHOLE card. The card's
// header and action row are sticky, so in the default phone viewport they
// pin mid-card, and a screenshot paints only what the viewport holds: the
// baseline would be of one scroll position, not of the card. The viewport is
// restored after, so no later subject inherits it.

async function inViewport(width: number, height: number, body: () => Promise<void>) {
  const before = { width: window.innerWidth, height: window.innerHeight };
  const outer = await commands.formViewport(width, height);
  try {
    await page.viewport(width, height);
    await body();
  } finally {
    await commands.formViewport(outer.width - 100, outer.height - 120);
    await page.viewport(before.width, before.height);
  }
  expectFullScale();
}

// The two failure tones, with the closed disclosure on a phone and the
// initially open unknown explanation on desktop (#576).
for (const light of [false, true]) {
  test(`dense: failed turn, phone${light ? ", on paper" : ""}`, async () => {
    await inViewport(320, 900, () =>
      light
        ? looksRightOnPaper(turnErrorCard.Default, "dense-failed-turn-phone")
        : looksRight(turnErrorCard.Default, "dense-failed-turn-phone"),
    );
  });
  test(`dense: failed turn, desktop${light ? ", on paper" : ""}`, async () => {
    await inViewport(900, 900, () =>
      light
        ? looksRightOnPaper(turnErrorCard.UnknownWide, "dense-failed-turn-wide")
        : looksRight(turnErrorCard.UnknownWide, "dense-failed-turn-wide"),
    );
  });
}

test("dense: ask list, thirty by three at 320px", async () => {
  await inViewport(320, 3000, () =>
    looksRight(questionAndMask.ListThirtyByThree, "dense-ask-list-thirty"),
  );
});

test("dense: ask list, thirty by three at 320px, on paper", async () => {
  await inViewport(320, 3000, () =>
    looksRightOnPaper(questionAndMask.ListThirtyByThree, "dense-ask-list-thirty"),
  );
});

test("dense: ask list, desktop", async () => {
  await inViewport(1024, 1500, () => looksRight(questionAndMask.ListWide, "dense-ask-list-wide"));
});

/** All subjects use the shared checksum-pinned design fonts. */
async function rankLooksRight(story: unknown, name: string, light: boolean) {
  await (light ? looksRightOnPaper(story, name) : looksRight(story, name));
}

for (const light of [false, true]) {
  test(`dense: rank fifteen, phone${light ? ", on paper" : ""}`, async () => {
    await inViewport(320, 2000, () =>
      rankLooksRight(rankedQuestion.RankFifteenCutoff, "dense-rank-fifteen", light),
    );
  });
  test(`dense: rank five, desktop${light ? ", on paper" : ""}`, async () => {
    await inViewport(1024, 1000, () =>
      rankLooksRight(rankedQuestion.RankWide, "dense-rank-wide", light),
    );
  });
}

// Capture the full card inside the browser frame, including its Submit row.
async function formBaseline(
  story: unknown,
  name: string,
  theme: "dark" | "light",
  desktop = false,
) {
  const width = desktop ? 960 : 320;
  const frameBefore = { width: innerWidth, height: innerHeight };
  const outerBefore = await commands.formViewport(width, 2400);
  try {
    await page.viewport(width, 2400);
    await (story as ComposedStory).run({ globals: { theme } });
    expect(document.documentElement.dataset.theme).toBe(theme);
    const card = document.querySelector<HTMLElement>(".bk-askform")!;
    expect(card.getBoundingClientRect().bottom).toBeLessThan(window.innerHeight);
    expect(card.getBoundingClientRect().width).toBe(width);
    if (card.dataset.state === "pending")
      expect(card.querySelector("[data-form-submit]")).not.toBeNull();
    console.info(
      `form layout ${name} ${theme}: ${card.getBoundingClientRect().width}×${card.getBoundingClientRect().height} CSS px`,
    );
    expectFullScale();
    await expect(card).toMatchScreenshot(`${name}-${theme}`, TOLERANCE);
  } finally {
    await commands.formViewport(outerBefore.width - 100, outerBefore.height - 120);
    await page.viewport(frameBefore.width, frameBefore.height);
  }
  expectFullScale();
}

test("form: FormThreeLevels", async () => {
  await formBaseline(conditionalForm.FormThreeLevels, "formthreelevels", "dark");
  await formBaseline(conditionalForm.FormThreeLevels, "formthreelevels", "light");
});

test("form: FormFourLevels", async () => {
  await formBaseline(conditionalForm.FormFourLevels, "formfourlevels", "dark");
  await formBaseline(conditionalForm.FormFourLevels, "formfourlevels", "light");
});

test("form: FormSwitchSetAside", async () => {
  await formBaseline(conditionalForm.FormSwitchSetAside, "formswitchsetaside", "dark");
  await formBaseline(conditionalForm.FormSwitchSetAside, "formswitchsetaside", "light");
});

test("form: FormAnsweredGames", async () => {
  await formBaseline(conditionalForm.FormAnsweredGames, "formansweredgames", "dark");
  await formBaseline(conditionalForm.FormAnsweredGames, "formansweredgames", "light");
});

test("form: desktop three levels", async () => {
  await formBaseline(conditionalForm.FormThreeLevelsWide, "formthreelevels-wide", "dark", true);
  await formBaseline(conditionalForm.FormThreeLevelsWide, "formthreelevels-wide", "light", true);
});

test("form: six-option scale at depth three", async () => {
  await formBaseline(conditionalForm.FormSixOptionScale, "formsixoptionscale", "dark");
  await formBaseline(conditionalForm.FormSixOptionScale, "formsixoptionscale", "light");
});
test("form: twelve nodes", async () => {
  await formBaseline(conditionalForm.FormNodeLimit, "formnodelimit", "dark");
  await formBaseline(conditionalForm.FormNodeLimit, "formnodelimit", "light");
});

// The overlay discs (#945, D52 §7) are paint over a transcript: an opaque
// disc, a pill that opens leftward and pushes its neighbour, and a gold cost
// with a printed reason on a disabled chip. Geometry and hits are asserted in
// `overlay-targets.visual.tsx`; these baselines catch a lost fill, edge or
// expansion that a rectangle cannot.
for (const light of [false, true]) {
  const paper = light ? ", on paper" : "";
  test(`chrome: discs over scrolled text, phone${paper}`, async () => {
    await inViewport(320, 260, () =>
      light
        ? looksRightOnPaper(discButton.OverScrolledText, "chrome-discs-scrolled")
        : looksRight(discButton.OverScrolledText, "chrome-discs-scrolled"),
    );
  });
  test(`chrome: New chat expanded beside Search, phone${paper}`, async () => {
    await inViewport(320, 120, () =>
      light
        ? looksRightOnPaper(discButton.PairNewChatExpanded, "chrome-discs-expanded")
        : looksRight(discButton.PairNewChatExpanded, "chrome-discs-expanded"),
    );
  });
  test(`conversation: chips with cost and a disabled reason, phone${paper}`, async () => {
    await inViewport(320, 160, () =>
      light
        ? looksRightOnPaper(suggestionChips.Disabled, "conversation-chips-disabled")
        : looksRight(suggestionChips.Disabled, "conversation-chips-disabled"),
    );
  });
}

// D59: the chat policy disc's six states, the top band with its label open
// beside the right-hand discs, and the panel as a sheet and as a popover.
for (const light of [false, true]) {
  const paper = light ? ", on paper" : "";
  for (const [story, name, width, height] of [
    [chatPolicy.States, "chrome-policy-states", 320, 340],
    [chatPolicy.TopBand, "chrome-policy-top-band", 320, 140],
    [chatPolicy.PanelOpenSheet, "chrome-policy-panel-sheet", 390, 700],
    [chatPolicy.PanelOpen, "chrome-policy-panel-popover", 900, 620],
  ] as const) {
    test(`chrome: ${name}${paper}`, async () => {
      await inViewport(width, height, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

// D55: new native primitives, new baselines only, at the design's 320px width.
for (const light of [false, true]) {
  for (const [story, name] of [
    [iconButton.TonesBySize, "primitives-icon-button"],
    [textButton.TonesBySize, "primitives-text-button"],
  ] as const) {
    test(`${name}${light ? ", light" : ""}`, async () => {
      await inViewport(320, 320, () =>
        light ? looksRightOnPaper(story, name) : looksRight(story, name),
      );
    });
  }
}

// The GitHub family (#3800, design #3795): each component's defining states
// at the design's two widths, 320px and the 680px desktop card, in both
// themes. Untrusted text, its interstitial as a dialog and as a sheet, every
// state chip, identity, the PR, issue, thread, commit, result list, the
// detail section's S0-S7 and the write views W1-W4. Security and reach are
// asserted in `github-untrusted.visual.tsx`; these catch a lost provenance
// border, a collapsed fact grid or a chip that changed colour.
const GITHUB: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [untrustedText.Subset, "github-untrusted-subset", 760, 300],
  [untrustedText.LinksNarrow, "github-untrusted-links-phone", 320, 220],
  [untrustedText.InterstitialOpen, "github-interstitial-dialog", 1280, 720],
  [untrustedText.InterstitialOpenNarrow, "github-interstitial-sheet", 320, 720],
  [ghState.EveryState, "github-states", 760, 640],
  [ghIdentity.StatesNarrow, "github-identity-phone", 320, 320],
  [ghIdentity.Participants, "github-participants", 760, 120],
  [ghPullRequest.ChangesRequested, "github-pr-changes-requested", 760, 1100],
  [ghPullRequest.MergedNarrow, "github-pr-merged-phone", 320, 1500],
  [ghPullRequest.CommitsTabNarrow, "github-pr-commits-phone", 320, 1500],
  [ghIssue.OpenNarrow, "github-issue-phone", 320, 1500],
  [ghThread.WithLinks, "github-thread", 760, 560],
  [ghCommit.MergeBanner, "github-merge", 760, 140],
  [ghCommit.LongSubjectUnknownAuthorNarrow, "github-commit-long-phone", 320, 140],
  [ghResults.Mixed, "github-results", 760, 700],
  [ghResults.RowExpandedNarrow, "github-results-expanded-phone", 320, 1000],
  [ghDetail.EveryState, "github-detail-states-phone", 320, 1100],
  [ghWrite.W1IssueApprovalNarrow, "github-write-issue-phone", 320, 640],
  [ghWrite.W3NotPosted, "github-write-not-posted", 760, 240],
  [ghWrite.W4CommentApproval, "github-write-comment", 760, 360],
];

// The Gmail family (#4209, rulings G1–G5), on the GitHub matrix: both
// widths, both themes. A structured list in each layout, the content list
// and an open row, the hidden-character markers, the folded thread (at rest:
// its story presses nothing) and its quoted history, every on-demand body
// state (and the one that waits on the chat's session grant at both widths)
// and the label overflow. Focus, targets and the structured view's
// no-sender guarantee are the stories' own play functions; these catch a
// lost provenance rule, a column that stopped moving at 560px or a marker
// chip that lost its frame.
const GMAIL: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [gmResults.Structured5, "gmail-results-structured", 760, 520],
  [gmResults.Structured5Narrow, "gmail-results-structured-phone", 320, 760],
  [gmResults.Content4, "gmail-results-content", 760, 640],
  [gmResults.ContentRowOpenNarrow, "gmail-results-content-open-phone", 320, 1200],
  [gmResults.HiddenCharsInSubjectNarrow, "gmail-hidden-chars-phone", 320, 360],
  [gmThread.FiveMessagesFoldedAtRest, "gmail-thread-folded", 760, 760],
  [gmThread.QuotedHistoryOpenNarrow, "gmail-thread-quoted-open-phone", 320, 1300],
  [gmMessage.RtlOverrideInBody, "gmail-message-hidden-chars", 760, 520],
  [gmMessage.EveryDetailState, "gmail-detail-states-phone", 320, 3000],
  [gmLabels.OverflowExpandedNarrow, "gmail-labels-phone", 320, 160],
  // #5542: the rest waits on this chat's session grant for reading emails, at both widths.
  [gmMessage.TruncatedNeedsGrant, "gmail-detail-needs-grant", 760, 640],
  [gmMessage.TruncatedNeedsGrantNarrow, "gmail-detail-needs-grant-phone", 320, 900],
];

// Google's read approval (#5208, card design D1–D7), on the same matrix:
// Brain's question over Google's inert message, every choice as one tap with
// the session choice after Allow once, the taint banner, Google's own label
// with a hidden character, a long query, the collapsed request opened, and
// the one-line answered state, closed and opened. These catch a choice that
// lost its effect chip, a message that stopped clamping or a quote rule that
// went missing; the inertness itself is the stories' own play functions.
const GOOGLE_READ: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [gReadApproval.ThreadRead, "google-read-thread", 760, 640],
  [gReadApproval.ThreadReadNarrow, "google-read-thread-phone", 320, 760],
  [gReadApproval.Search, "google-read-search", 760, 600],
  [gReadApproval.LongQueryNarrow, "google-read-long-query-phone", 320, 860],
  [gReadApproval.TaintedNarrow, "google-read-tainted-phone", 320, 820],
  [gReadApproval.UnknownChoiceLabelledNarrow, "google-read-unknown-choice-phone", 320, 760],
  [gReadApproval.MessageHostile, "google-read-hostile-message", 760, 640],
  [gReadApproval.GoogleRequestOpenNarrow, "google-read-request-open-phone", 320, 1200],
  [gReadApproval.AnsweredOnce, "google-read-answered", 760, 120],
  [gReadApproval.AnsweredOpenNarrow, "google-read-answered-open-phone", 320, 1200],
  // #5268: the mail a read is for, named from this chat's own results.
  [gReadApproval.ItemThread, "google-read-item-thread", 760, 700],
  [gReadApproval.ItemThreadNarrow, "google-read-item-thread-phone", 320, 880],
  [gReadApproval.ItemMessage, "google-read-item-message", 760, 700],
  [gReadApproval.ItemUnknownNarrow, "google-read-item-unknown-phone", 320, 820],
  [gReadApproval.ItemLongSubjectNarrow, "google-read-item-long-subject-phone", 320, 1040],
  [gReadApproval.ItemHostile, "google-read-item-hostile", 760, 720],
  [gReadApproval.ItemHostileNarrow, "google-read-item-hostile-phone", 320, 960],
  [gReadApproval.ItemMissingNarrow, "google-read-item-missing-phone", 320, 880],
  [gReadApproval.SearchIgnoresItemNarrow, "google-read-item-search-phone", 320, 760],
  // #5268 review F2: every item case at both widths, and the unavailable state.
  [gReadApproval.ItemMessageNarrow, "google-read-item-message-phone", 320, 880],
  [gReadApproval.ItemUnknown, "google-read-item-unknown", 760, 680],
  [gReadApproval.ItemLongSubject, "google-read-item-long-subject", 760, 760],
  [gReadApproval.ItemMissing, "google-read-item-missing", 760, 700],
  [gReadApproval.SearchIgnoresItem, "google-read-item-search", 760, 600],
  [gReadApproval.ItemUnavailable, "google-read-item-unavailable", 760, 680],
  [gReadApproval.ItemUnavailableNarrow, "google-read-item-unavailable-phone", 320, 820],
  // A Google approval the app cannot read (#5471): the words, the raw input and
  // Don't allow only, with the deny key printed, and the restored chip.
  [gUnreadable.Pending, "google-unreadable", 760, 360],
  [gUnreadable.PendingNarrow, "google-unreadable-phone", 320, 480],
  [gUnreadable.DenyKeyPrinted, "google-unreadable-key", 760, 360],
  [gUnreadable.RestoredNarrow, "google-unreadable-restored-phone", 320, 480],
  // Its answer never left for want of the request's turn (#5599): the alert under Don't allow.
  [gUnreadable.Unsent, "google-unreadable-unsent", 760, 440],
  [gUnreadable.UnsentNarrow, "google-unreadable-unsent-phone", 320, 640],
  // A raw input taller than the card allows scrolls down inside it (#5560).
  [gUnreadable.TallRawInput, "google-unreadable-tall", 760, 520],
  [gUnreadable.TallRawInputNarrow, "google-unreadable-tall-phone", 320, 600],
  // A request that names itself a read but does not read as one (#5483): the same card and words.
  [gUnreadable.SelfNamedRead, "google-unreadable-read", 760, 480],
  [gUnreadable.SelfNamedReadNarrow, "google-unreadable-read-phone", 320, 640],
];

// Google's reads answered without a card and the chat's read grants (#5215),
// the card's quieter siblings, on the same matrix: every state at both widths.
// The answered line at rest and opened to Google's dialog, a long dialog
// unfolded, hostile text in the dialog, a line whose grant ended, an answer
// withheld before it left (#5576), alone and in a change's run; the grouped
// line for a search's reads (the design for records that carry an explicit
// call identity: ui-react draws one line per record until they do); and the
// grant list live, near its limit, with an ended row, unconfirmed after a
// failed check, and empty. These catch a line that grew a second row, a list
// row that lost its meter or a quote rule that went missing; inertness and the
// one-press end are the stories' own play functions.
const GOOGLE_READ_ANSWERED: [
  story: unknown,
  name: string,
  width: 320 | 760 | 1280,
  height: number,
][] = [
  [gReadAnswered.SingleAnswered, "google-read-answered-line", 760, 120],
  [gReadAnswered.SingleAnsweredNarrow, "google-read-answered-line-phone", 320, 120],
  [gReadAnswered.SingleAnsweredOpen, "google-read-answered-line-open", 760, 380],
  [gReadAnswered.SingleAnsweredOpenNarrow, "google-read-answered-line-open-phone", 320, 440],
  [gReadAnswered.SearchGrouped, "google-read-answered-search-grouped", 760, 840],
  [gReadAnswered.SearchGroupedNarrow, "google-read-answered-search-grouped-phone", 320, 980],
  [gReadAnswered.ChangeReads, "google-read-answered-change-reads", 760, 640],
  [gReadAnswered.ChangeReadsNarrow, "google-read-answered-change-reads-phone", 320, 760],
  [gReadAnswered.LongDialog, "google-read-answered-long", 760, 520],
  [gReadAnswered.LongDialogNarrow, "google-read-answered-long-phone", 320, 660],
  [gReadAnswered.HostileDialog, "google-read-answered-hostile", 760, 420],
  [gReadAnswered.HostileDialogNarrow, "google-read-answered-hostile-phone", 320, 500],
  [gReadAnswered.EndedGrant, "google-read-answered-ended", 760, 120],
  [gReadAnswered.EndedGrantNarrow, "google-read-answered-ended-phone", 320, 120],
  // An answer that never left (#5576): the line at rest and opened, and a change's run with one of its two withheld.
  [gReadAnswered.Withheld, "google-read-answered-withheld", 760, 120],
  [gReadAnswered.WithheldNarrow, "google-read-answered-withheld-phone", 320, 120],
  [gReadAnswered.WithheldOpen, "google-read-answered-withheld-open", 760, 440],
  [gReadAnswered.WithheldOpenNarrow, "google-read-answered-withheld-open-phone", 320, 520],
  [gReadAnswered.ChangeReadsPartlyWithheld, "google-read-answered-change-reads-withheld", 760, 700],
  [
    gReadAnswered.ChangeReadsPartlyWithheldNarrow,
    "google-read-answered-change-reads-withheld-phone",
    320,
    840,
  ],
  [gReadGrants.Live, "google-read-grants", 760, 320],
  [gReadGrants.LiveNarrow, "google-read-grants-phone", 320, 360],
  [gReadGrants.NearLimit, "google-read-grants-near-limit", 760, 240],
  [gReadGrants.NearLimitNarrow, "google-read-grants-near-limit-phone", 320, 240],
  [gReadGrants.Ended, "google-read-grants-ended", 760, 320],
  [gReadGrants.EndedNarrow, "google-read-grants-ended-phone", 320, 340],
  [gReadGrants.Unverified, "google-read-grants-unverified", 760, 360],
  [gReadGrants.UnverifiedNarrow, "google-read-grants-unverified-phone", 320, 400],
  [gReadGrants.Empty, "google-read-grants-empty", 760, 200],
  [gReadGrants.EmptyNarrow, "google-read-grants-empty-phone", 320, 200],
  // An end on its way (#5584): that grant's End reads Ending…, and every End holds.
  [gReadGrants.Ending, "google-read-grants-ending", 760, 320],
  [gReadGrants.EndingNarrow, "google-read-grants-ending-phone", 320, 360],
];
// Settings › Google (#4218), on the same matrix: the assembled section at both
// widths, the restricted state and a read-only grant; the policy controls with
// the operations unfolded, an entry refused in place and a proposal under
// review; the confirmations and a voice provider's question; and disconnect's
// review, its confirmation, and the two answers that are not complete. These
// catch a segment that lost its checked ring, a refusal drawn away from its
// field or a kept chat's fate gone grey; payloads, focus and the confirmation
// step are the stories' own play functions.
const GOOGLE_SETTINGS: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [gSettings.Assembled, "google-settings", 760, 2200],
  [gSettings.AssembledNarrow, "google-settings-phone", 320, 3600],
  [gSettings.RestrictedNarrow, "google-settings-restricted-phone", 320, 1100],
  [gSettings.ReadOnlyGrant, "google-settings-read-only", 760, 760],
  [gPolicy.OperationsNarrow, "google-policy-operations-phone", 320, 2600],
  [gPolicy.RefusedInPlaceNarrow, "google-policy-refused-phone", 320, 1500],
  [gPolicy.Pending, "google-policy-pending", 760, 1200],
  [gTrainingList.ConfirmedNarrow, "google-training-phone", 320, 760],
  [gTrainingList.VoiceQuestionNarrow, "google-training-voice-question-phone", 320, 1100],
  [gDisconnect.Review, "google-disconnect-review", 760, 900],
  [gDisconnect.ReviewNarrow, "google-disconnect-review-phone", 320, 1200],
  [gDisconnect.ConfirmKeepingOneNarrow, "google-disconnect-confirm-phone", 320, 640],
  [gDisconnect.RevocationFailed, "google-disconnect-revocation-failed", 760, 560],
  [gDisconnect.PartialNarrow, "google-disconnect-partial-phone", 320, 900],
];
// Brain's training warning (#5127), on the same matrix: the pending card for a
// known provider on a subscription and an unknown gateway with a long address,
// and the answered line for each answer. These catch a fact row that lost its
// caption, an address that escaped at 320px or a line that grew a second row.
const GOOGLE_TRAINING: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [gTraining.Subscription, "google-training-subscription", 760, 520],
  [gTraining.SubscriptionNarrow, "google-training-subscription-phone", 320, 700],
  [gTraining.UnknownGatewayNarrow, "google-training-gateway-phone", 320, 760],
  [gTraining.Confirmed, "google-training-confirmed", 760, 120],
  [gTraining.NotSentNarrow, "google-training-not-sent-phone", 320, 120],
  [gTraining.ConfirmedOpenNarrow, "google-training-confirmed-open-phone", 320, 760],
];
// Brain's note card (#5126), on the same matrix: the pending card for a named
// note, for an update spread over several fields and for a deep path that
// must wrap at 320px, the unchecked write (also with a full record, #5612),
// a source line whose Gmail web link must wrap at 320px (#5612), and the
// answered line for each answer. These catch a fact that lost its caption, a
// path or link that escaped the card, a preview that grew the card instead of
// scrolling, or a line that grew a second row.
const GOOGLE_NOTE: [story: unknown, name: string, width: 320 | 760 | 1280, height: number][] = [
  [gNote.Pending, "google-note-pending", 760, 820],
  [gNote.PendingNarrow, "google-note-pending-phone", 320, 1040],
  [gNote.FieldsNarrow, "google-note-fields-phone", 320, 1040],
  [gNote.DeepPathNarrow, "google-note-deep-path-phone", 320, 1100],
  [gNote.Unverified, "google-note-unverified", 760, 760],
  [gNote.UnverifiedNarrow, "google-note-unverified-phone", 320, 980],
  [gNote.UnverifiedFullNarrow, "google-note-unverified-full-phone", 320, 980],
  [gNote.SourceLineNarrow, "google-note-source-line-phone", 320, 1100],
  [gNote.Written, "google-note-written", 760, 120],
  [gNote.NotWrittenNarrow, "google-note-not-written-phone", 320, 120],
  [gNote.WrittenOpenNarrow, "google-note-written-open-phone", 320, 1100],
];
/** Like `inViewport`, with the outer window grown to fit, so a tall card is captured at 1:1 rather than scaled down. */
async function inTallViewport(width: number, height: number, body: () => Promise<void>) {
  const frameBefore = { width: window.innerWidth, height: window.innerHeight };
  const outerBefore = await commands.formViewport(width, height);
  try {
    await page.viewport(width, height);
    await body();
  } finally {
    await commands.formViewport(outerBefore.width - 100, outerBefore.height - 120);
    await page.viewport(frameBefore.width, frameBefore.height);
  }
  expectFullScale();
}
for (const light of [false, true]) {
  for (const [story, name, width, height] of [
    ...GITHUB,
    ...GMAIL,
    ...GOOGLE_READ,
    ...GOOGLE_READ_ANSWERED,
    ...GOOGLE_TRAINING,
    ...GOOGLE_NOTE,
    ...GOOGLE_SETTINGS,
  ]) {
    test(`${name}${light ? ", on paper" : ""}`, async () => {
      await inTallViewport(width, height, async () => {
        await (light ? looksRightOnPaper(story, name) : looksRight(story, name));
        expect(
          document.body.getBoundingClientRect().width,
          `${name}: captured at its viewport width`,
        ).toBe(width);
      });
    });
  }
}

// The Gmail standing-permission lists (#4212): remembered approvals at the
// 680px desktop column and on a phone, a chat's allowances on a phone, and a
// used-up allowance. Each list is drawn in a column of exactly its story's
// width, so the phone cases fill the 320px viewport. Targets, focus and copy
// are asserted by the stories' plays and `google-targets.visual.tsx`; these
// catch a lost hairline, a moved "since" line or an amber count gone grey.
const GOOGLE: [story: unknown, name: string, width: 320 | 760, height: number][] = [
  [googleApprovals.TwoAccounts, "google-approvals", 760, 420],
  [googleApprovals.OneAccountNarrow, "google-approvals-phone", 320, 520],
  [googleAllowances.NearlyUsedNarrow, "google-allowances-phone", 320, 480],
  [googleAllowances.UsedUpNarrow, "google-allowances-used-phone", 320, 480],
  // A read that failed, and rows the host cannot show (#4212 round 2): the red
  // error box with Try again, never the ghost; the amber count notice with
  // rows above it and the revoke-error banner under it; and a count alone.
  [googleApprovals.FailedNarrow, "google-approvals-failed-phone", 320, 420],
  [googleApprovals.PartialRevokeErrorNarrow, "google-approvals-partial-phone", 320, 640],
  [googleAllowances.FailedNarrow, "google-allowances-failed-phone", 320, 420],
  [googleAllowances.PartialOnlyNarrow, "google-allowances-partial-phone", 320, 400],
];
for (const light of [false, true]) {
  for (const [story, name, width, height] of GOOGLE) {
    test(`${name}${light ? ", on paper" : ""}`, async () => {
      await inTallViewport(width, height, async () => {
        await (light ? looksRightOnPaper(story, name) : looksRight(story, name));
        expect(
          document.body.getBoundingClientRect().width,
          `${name}: captured at its viewport width`,
        ).toBe(width);
        const list = document.querySelector("[data-google-approvals], [data-google-allowances]")!;
        expect(list.getBoundingClientRect().width, `${name}: the list drew at its column`).toBe(
          width === 320 ? 320 : 680,
        );
      });
    });
  }
}
