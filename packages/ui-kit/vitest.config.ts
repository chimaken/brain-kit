import { clientTurnServer } from "../ui-react/tests/browser/client-turn-server-command.ts";
import { recordingProof } from "../ui-react/tests/browser/offline/recording-proof.ts";
import { conversationServer } from "../ui-react/tests/browser/conversation-server-command.ts";
import {
  diagramArtifact,
  diagramFontStyles,
  diagramRasterComparison,
  diagramRepaintParity,
  fullRasterChromiumArgs,
} from "../ui-react/tests/browser/diagram-export-command.ts";
import { diagramCapture, diagramFixture } from "../ui-react/tests/browser/diagram-proof-command.ts";
import {
  mermaidMedia,
  mermaidOutput,
  mermaidScreenComparison,
} from "../ui-react/tests/browser/mermaid-proof-command.ts";
import { consumerParityViewport } from "./tests/visual/consumer-parity-viewport.ts";
import { artifactParityRoute } from "./tests/visual/artifact-parity-route.ts";
import { storageServer } from "../ui-react/tests/browser/storage-server-command.ts";
import { safetyServer } from "../ui-react/tests/browser/safety-server-command.ts";
import { policyServer } from "../ui-react/tests/browser/policy-server-command.ts";
import { hygieneLoop } from "../ui-react/tests/browser/hygiene-loop-command.ts";
import { hygieneLifecycleFailures } from "../ui-react/tests/browser/hygiene-lifecycle-failures.ts";
import {
  hygieneContextLifecycle,
  hygieneLifecycle,
  hygieneLifecycleCleanup,
} from "../ui-react/tests/browser/hygiene-lifecycle-command.ts";
import { hygieneServer } from "../ui-react/tests/browser/hygiene-server-command.ts";
import { dispatchActions } from "../ui-react/tests/browser/dispatch-actions-command.ts";
import { safetyGapChats } from "../ui-react/tests/browser/safety-gap-command.ts";
import { keyboardHintsLive } from "../ui-react/tests/browser/keyboard-hints-live-command.ts";
import { transcriptionHttp } from "../ui-react/tests/browser/offline/transcription-http.ts";
import path from "node:path";
import { MeasuredBrowserSequencer } from "../../scripts/browser-sequencer.ts";
import { fileURLToPath } from "node:url";

import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig, mergeConfig } from "vitest/config";

import { requestLog, startRequestLog } from "./tests/visual/request-log.ts";
import { grantMicrophone } from "./tests/visual/microphone-permission.ts";
import {
  formViewport,
  formConsumerStyles,
  htmlPreviewFixture,
  overlayImageFixture,
  overlayImageRelease,
  codeHighlightFailure,
  codeHighlightFailureCount,
} from "./tests/visual/form-browser.ts";
import {
  browserIsolationSnapshot,
  browserIsolationCheckViewport,
  browserIsolationRestoreMotion,
} from "./tests/visual/browser-isolation-command.ts";
import { chromiumTextArgs } from "./tests/visual/chromium-text-args.ts";

/**
 * Every Chromium browser draws text with grayscale antialiasing (#5291).
 * Otherwise Chromium chooses LCD subpixel or grayscale text per composited
 * layer, so the same glyphs can come out in either mode depending on what the
 * compositor did before a capture. In `browser_determinism`, a second pass of
 * `subjects.visual.tsx` in the same browser drew two phone screens' text with
 * LCD colour fringes where the first pass and the baselines were grayscale:
 * 8,053 pixels apart, at a tolerance of about 240. With LCD text off there is
 * one mode whatever the layer tree does, and every baseline is taken in it.
 * WebKit takes no Chromium flags and keeps the bare provider.
 */
const chromiumProvider = (options: NonNullable<Parameters<typeof playwright>[0]> = {}) =>
  playwright({
    ...options,
    launchOptions: {
      ...options.launchOptions,
      args: [...chromiumTextArgs, ...(options.launchOptions?.args ?? [])],
    },
  });
import { dictationThemeStyles, dictationMotion } from "./tests/visual/dictation-motion.ts";
import {
  moduleSettingsScreenshot,
  moduleSettingsImportGate,
} from "./tests/visual/module-settings-browser.ts";
import { dictationPointer } from "./tests/visual/dictation-pointer.ts";
import { focusCapture } from "./tests/visual/focus-browser.ts";
import { statusCapture } from "./tests/visual/status-indicator-browser.ts";
import { buttonPointer, buttonCapture } from "./tests/visual/button-browser.ts";
import {
  ghostMedia,
  ghostPixels,
  ghostMaskPixels,
  ghostTrace,
} from "./tests/visual/ghost-browser.ts";
import { rankTap, rankTouch } from "./tests/visual/rank-pointer.ts";
import { sheetInput } from "./tests/visual/sheet-pointer.ts";
import {
  overlayMouse,
  parkPointer,
  destinationPaint,
  destinationMotion,
  destinationSafeArea,
  destinationFilesImportGate,
} from "./tests/visual/overlay-pointer.ts";
import {
  rankFooterFonts,
  rankFooterDrag,
  rankFooterCapture,
} from "./tests/visual/rank-footer-browser.ts";
import { designFontUsage } from "./tests/visual/design-font-browser.ts";
import { canvasEncodingLoad } from "./tests/visual/canvas-encoding-load.ts";
import { coldCapture } from "../ui-react/tests/browser/offline/cold-capture/commands.ts";
import { shareReview } from "../ui-react/tests/browser/share-review/commands.ts";
import { offlineScene } from "../ui-react/tests/browser/offline/scene-commands.ts";
import { fakeMicrophoneFile } from "../ui-react/tests/browser/offline/fake-microphone-file.ts";
import viteConfig from "./vite.config.ts";

const dirname = path.dirname(fileURLToPath(import.meta.url));

// Every story becomes a Vitest test — a render smoke test plus its play
// function — running in a real Chromium through Playwright, not happy-dom.
// This is a SEPARATE runner from the repo's `bun test`; the two coexist and
// are run as two commands.
//
// There is deliberately no `.storybook/vitest.setup.ts`: since Storybook 10.3
// the addon applies `setProjectAnnotations` itself, and adding the file back
// makes it skip that and warn. The published docs snippets are stale on this.
//
// Two story projects, one per theme — D9's matrix. `initialGlobals` pins the
// addon-themes `theme` global for every story the project runs, so the light
// project renders all 540-odd stories on paper with the same play functions
// and the same a11y gate at `'error'`. That is the light theme's contrast
// proof: axe on every rendered story, not a table of numbers.
const storyProject = (name: string, theme: string) => ({
  extends: true as const,
  plugins: [
    storybookTest({
      configDir: path.join(dirname, ".storybook"),
      storybookScript: "bun run storybook --no-open",
      storybookUrl: process.env.SB_URL,
      initialGlobals: { theme },
    }),
  ],
  test: {
    name,
    provide: { storyTheme: theme, browserIsolation: "stories" as const },
    setupFiles: ["./tests/visual/story-theme-setup.ts", "./tests/visual/story-isolation-setup.ts"],
    browser: {
      enabled: true,
      commands: { consumerParityViewport, artifactParityRoute },
      provider: chromiumProvider({}),
      headless: true,
      instances: [{ browser: "chromium" as const }],
    },
  },
});

// Chromium's pointer settings are bit fields: coarse=2, fine=4. Keep each
// input scene in its own browser; the tests assert the actual media queries
// before measuring CSS or dispatching native touch input (no matchMedia mock).
// The rail, the overlay discs and the working-session strip (#949) share these
// scenes. The strip's pixel baselines are taken in `rail-mixed` only, so one
// image covers each case.
const RAIL_THREE_LANE_SPECS = [
  "tests/visual/google-targets.visual.tsx",
  "tests/visual/native-buttons.visual.tsx",
  "tests/visual/filter-row-targets.visual.tsx",
  "tests/visual/composer-targets.visual.tsx",
  "tests/visual/side-rail-targets.visual.tsx",
  "tests/visual/button-hover-contrast.visual.tsx",
  "tests/visual/overlay-targets.visual.tsx",
  "tests/visual/session-strip.visual.tsx",
  "tests/visual/pending-follow-ups.visual.tsx",
  "tests/visual/palette-reasons.visual.tsx",
  "tests/visual/status-indicator-targets.visual.tsx",
  "../ui-react/tests/browser/desktop-navigation.pointer.tsx",
  "../ui-react/tests/browser/keyboard-hints.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.targets.pointer.tsx",
  "../ui-react/tests/browser/hit-reach.app.pointer.tsx",
  "../ui-react/tests/browser/hit-reach.settings.pointer.tsx",
  "../ui-react/tests/browser/hit-reach.google.pointer.tsx",
  "../ui-react/tests/browser/hit-reach.google-mail-approval.pointer.tsx",
  "../ui-react/tests/browser/attach-tooltip.pointer.tsx",
  "../ui-react/tests/browser/composer-mic.pointer.tsx",
];

// Specs whose assertions branch strictly on fine vs coarse pointer without a
// distinct mixed-pointer (coexistence of `⌘` hints / hover + 44px touch) rule (#5185–#5189).
const RAIL_TWO_LANE_SPECS = [
  "../ui-react/tests/browser/recordings-tray.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.desktop.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.parity.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.handoff.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.durable-actions.pointer.tsx",
  "../ui-react/tests/browser/hit-reach.trust-settings.pointer.tsx",
  "../ui-react/tests/browser/phone-navigation.pointer.tsx",
  "../ui-react/tests/browser/destination-press.pointer.tsx",
  "../ui-react/tests/browser/working-sessions.pointer.tsx",
  "../ui-react/tests/browser/session-drafts.pointer.tsx",
  "../ui-react/tests/browser/overlay-stacking.pointer.tsx",
  "../ui-react/tests/browser/framed-diagram-controls.pointer.tsx",
];

// Pointer-independent navigation-reach specs that share `navigation-reach-fixture.tsx`
// (`railPointer` context) and only need one Chromium lane (#5186).
const RAIL_FINE_ONLY_SPECS = [
  "../ui-react/tests/browser/navigation-reach.keyboard.pointer.tsx",
  "../ui-react/tests/browser/navigation-reach.inventory.pointer.tsx",
];

const railProject = (mode: "fine" | "coarse" | "mixed") => ({
  extends: true as const,
  test: {
    name: `rail-${mode}`,
    // The app's own rail and palette (#946), phone navigation (#947) and
    // pressing the current destination (#1078) and the working sessions
    // (#950) and the #929 reach proof (#953) run here too, for the real
    // pointer; they need the consumer stylesheet. Button's hover text
    // contrast (#974) and the palette's reason rows (#1106) are measured
    // under all three pointers as well, and so is FilterRow's default reach
    // (#4086).
    include: [
      ...RAIL_THREE_LANE_SPECS,
      ...(mode === "mixed" ? [] : RAIL_TWO_LANE_SPECS),
      ...(mode === "fine" ? RAIL_FINE_ONLY_SPECS : []),
    ],
    provide: {
      railPointer: mode,
      keyboardHintsLive: false,
      expectedReducedMotion: "reduce" as const,
    },
    browser: {
      enabled: true,
      commands: {
        sheetInput,
        rankTouch,
        rankTap,
        formViewport,
        formConsumerStyles,
        htmlPreviewFixture,
        overlayImageFixture,
        overlayImageRelease,
        buttonPointer,
        focusCapture,
        overlayMouse,
        parkPointer,
        destinationPaint,
        destinationMotion,
        destinationSafeArea,
        destinationFilesImportGate,
        dictationMotion,
      },
      provider: chromiumProvider({
        launchOptions: {
          args: [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${fakeMicrophoneFile()}`,
            "--autoplay-policy=no-user-gesture-required",
            `--blink-settings=availablePointerTypes=${mode === "mixed" ? 6 : mode === "coarse" ? 2 : 4},primaryPointerType=${mode === "coarse" ? 2 : 4}`,
          ],
        },
        contextOptions: { reducedMotion: "reduce" },
      }),
      headless: true,
      instances: [{ browser: "chromium" as const }],
    },
  },
});

export default mergeConfig(
  viteConfig,
  defineConfig({
    // The story addon inserts preview-head.html into its runner HTML. Its
    // network font links would compete with the shared locked offline faces.
    plugins: [
      {
        name: "locked-preview-fonts",
        transformIndexHtml: {
          order: "post",
          handler: (html) =>
            html.replace(
              /<link\b[^>]*href="https:\/\/fonts\.(?:googleapis|gstatic)\.com(?:\/[^\"]*)?"[^>]*>/g,
              "",
            ),
        },
      },
    ],
    test: {
      sequence: { sequencer: MeasuredBrowserSequencer },
      provide: {
        proofWorkerMode: "selected-zero-v1",
        browserIsolation: "full" as const,
        expectedReducedMotion: "no-preference" as const,
      },
      setupFiles: [
        "./tests/visual/worker-boundary-setup.ts",
        "./tests/visual/design-font-setup.ts",
        "./tests/visual/browser-isolation-setup.ts",
      ],
      browser: {
        commands: {
          designFonts: rankFooterFonts,
          designFontUsage,
          browserIsolationSnapshot,
          browserIsolationCheckViewport,
          browserIsolationRestoreMotion,
        },
        // A screenshot mismatch writes its reference, actual and diff images
        // to `<root>/<attachmentsDir>/<spec dir relative to root>`. A
        // `../ui-react` spec's directory climbs out of the attachments
        // directory (packages/ui-kit/ui-react/...), where CI's diagnostic
        // upload never looks. Name the spec directory from packages/ instead,
        // so every mismatch lands under .vitest-attachments (#4969).
        expect: {
          toMatchScreenshot: {
            resolveDiffPath: ({
              arg,
              ext,
              root,
              attachmentsDir,
              browserName,
              platform,
              testFileDirectory,
              testFileName,
            }) =>
              path.resolve(
                root,
                attachmentsDir,
                path.relative(path.resolve(root, ".."), path.resolve(root, testFileDirectory)),
                testFileName,
                `${arg}-${browserName}-${platform}${ext}`,
              ),
          },
        },
      },
      projects: [
        {
          extends: true,
          test: {
            name: "diagrams-chromium",
            provide: { expectedReducedMotion: "reduce" as const },
            include: ["../ui-react/tests/browser/diagrams-*.layout.tsx"],
            browser: {
              enabled: true,
              screenshotFailures: false,
              commands: {
                diagramRasterComparison,
                diagramRepaintParity,
                diagramFontStyles,
                diagramArtifact,
                mermaidScreenComparison,
                diagramCapture,
                diagramFixture,
                overlayMouse,
                mermaidMedia,
                mermaidOutput,
                formConsumerStyles,
                formViewport,
              },
              provider: chromiumProvider({
                contextOptions: { reducedMotion: "reduce" },
                launchOptions: { args: fullRasterChromiumArgs },
              }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "diagrams-webkit",
            provide: { expectedReducedMotion: "reduce" as const },
            include: ["../ui-react/tests/browser/diagrams-*.layout.tsx"],
            browser: {
              enabled: true,
              screenshotFailures: false,
              commands: {
                diagramRasterComparison,
                diagramRepaintParity,
                diagramFontStyles,
                diagramArtifact,
                mermaidScreenComparison,
                diagramCapture,
                diagramFixture,
                overlayMouse,
                mermaidMedia,
                mermaidOutput,
                formConsumerStyles,
                formViewport,
              },
              provider: playwright({ contextOptions: { reducedMotion: "reduce" } }),
              headless: true,
              instances: [{ browser: "webkit" }],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "ui-react-layout",
            provide: {
              proofWorkerMode: "fresh-worker-runtime-v1",
              expectedReducedMotion: "reduce" as const,
            },
            // Measurements of the real consumer, kept out of Bun's test glob,
            // and the offline fault harness's self-tests (#1016).
            include: [
              "../ui-react/tests/browser/**/*.layout.tsx",
              "../ui-react/tests/browser/**/*.offline.tsx",
              "../ui-react/tests/browser/dictation-notice.pointer.tsx",
              "../ui-react/tests/browser/close-requests.pointer.tsx",
              "../ui-react/tests/browser/session-profile.pointer.tsx",
              "../ui-react/tests/browser/turn-budget.pointer.tsx",
            ],
            exclude: ["../ui-react/tests/browser/diagrams-*.layout.tsx"],
            browser: {
              enabled: true,
              screenshotFailures: false,
              commands: {
                clientTurnServer,
                safetyServer,
                recordingProof,
                rankTap,
                conversationServer,
                mermaidMedia,
                mermaidOutput,
                mermaidScreenComparison,
                buttonCapture,
                overlayMouse,
                parkPointer,
                dictationMotion,
                policyServer,
                storageServer,
                hygieneLoop,
                hygieneServer,
                hygieneLifecycle,
                hygieneContextLifecycle,
                hygieneLifecycleCleanup,
                hygieneLifecycleFailures,
                dispatchActions,
                safetyGapChats,
                sheetInput,
                focusCapture,
                formViewport,
                formConsumerStyles,
                overlayImageFixture,
                overlayImageRelease,
                destinationSafeArea,
                destinationMotion,
                destinationPaint,
                rankFooterFonts,
                codeHighlightFailure,
                codeHighlightFailureCount,
                offlineScene,
                coldCapture,
                shareReview,
                transcriptionHttp,
                startRequestLog,
                requestLog,
                grantMicrophone,
              },
              // The fake microphone plays the generated 10-second fixture
              // (#1016). Chromium reads the file at launch, so it is written
              // when this config loads; the fake UI grants the permission.
              // Audio contexts start without a gesture, as the injected
              // microphone and the tone check need.
              provider: chromiumProvider({
                launchOptions: {
                  args: [
                    "--use-fake-ui-for-media-stream",
                    "--use-fake-device-for-media-stream",
                    `--use-file-for-fake-audio-capture=${fakeMicrophoneFile()}`,
                    "--autoplay-policy=no-user-gesture-required",
                  ],
                },
                contextOptions: { reducedMotion: "reduce" },
              }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "ui-react-endurance",
            provide: {
              proofWorkerMode: "fresh-worker-runtime-v1",
              expectedReducedMotion: "reduce" as const,
            },
            // Real-time native media proof has its own scheduling and discovery;
            // keep the same offline launch, commands and lifecycle as layout.
            include: ["../ui-react/tests/browser/**/*.endurance.tsx"],
            browser: {
              enabled: true,
              screenshotFailures: false,
              commands: {
                recordingProof,
                buttonCapture,
                overlayMouse,
                dictationMotion,
                policyServer,
                hygieneLoop,
                hygieneServer,
                hygieneLifecycle,
                hygieneContextLifecycle,
                hygieneLifecycleCleanup,
                hygieneLifecycleFailures,
                dispatchActions,
                sheetInput,
                focusCapture,
                formViewport,
                formConsumerStyles,
                rankFooterFonts,
                codeHighlightFailure,
                codeHighlightFailureCount,
                offlineScene,
                coldCapture,
                shareReview,
                transcriptionHttp,
                startRequestLog,
                requestLog,
                grantMicrophone,
              },
              // The fake microphone plays the generated 10-second fixture
              // (#1016). Chromium reads the file at launch, so it is written
              // when this config loads; the fake UI grants the permission.
              // Audio contexts start without a gesture, as the injected
              // microphone and the tone check need.
              provider: chromiumProvider({
                launchOptions: {
                  args: [
                    "--use-fake-ui-for-media-stream",
                    "--use-fake-device-for-media-stream",
                    `--use-file-for-fake-audio-capture=${fakeMicrophoneFile()}`,
                    "--autoplay-policy=no-user-gesture-required",
                  ],
                },
                contextOptions: { reducedMotion: "reduce" },
              }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        storyProject("storybook", "dark"),
        storyProject("storybook-light", "light"),
        railProject("fine"),
        railProject("coarse"),
        railProject("mixed"),
        {
          extends: true,
          test: {
            name: "visual",
            // `.visual.tsx`, deliberately NOT `.test.tsx`: the repo's `bun run test`
            // globs `packages/**` for `*.test.ts(x)` and would claim these, then
            // fail on the first story import because bun's runner has no Vite and
            // cannot resolve `#.storybook/preview`. Two runners, two extensions.
            include: ["tests/visual/**/*.visual.tsx"],
            exclude: [
              "tests/visual/native-buttons.visual.tsx",
              "tests/visual/filter-row-targets.visual.tsx",
              "tests/visual/google-targets.visual.tsx",
              "tests/visual/composer-targets.visual.tsx",
              "tests/visual/rank-footer-touch.visual.tsx",
              "tests/visual/module-settings.visual.tsx",
              "tests/visual/subjects.visual.tsx",
              "tests/visual/dictation-panel.visual.tsx",
              "tests/visual/side-rail-targets.visual.tsx",
              "tests/visual/button-hover-contrast.visual.tsx",
              "tests/visual/overlay-targets.visual.tsx",
              "tests/visual/session-strip.visual.tsx",
              "tests/visual/pending-follow-ups.visual.tsx",
              "tests/visual/palette-reasons.visual.tsx",
              "tests/visual/status-indicator-targets.visual.tsx",
            ],
            browser: {
              enabled: true,
              // The link card's no-request proof reads the network from
              // Playwright (`tests/visual/request-log.ts`).
              commands: {
                sheetInput,
                startRequestLog,
                requestLog,
                rankTouch,
                statusCapture,
                rankFooterFonts,
                rankFooterDrag,
                rankFooterCapture,
                formViewport,
                formConsumerStyles,
                buttonPointer,
                buttonCapture,
                focusCapture,
                ghostMedia,
                ghostPixels,
                ghostMaskPixels,
                ghostTrace,
                canvasEncodingLoad,
                dictationMotion,
              },
              // Chromium's own web-test mode retains native encoding without
              // waiting for idle periods that can exceed a functional poll (#940).
              provider: chromiumProvider({
                launchOptions: { args: ["--enable-blink-features=NoIdleEncodingForWebTests"] },
              }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            // Chromium's touch-emulation disable does not restore a fine
            // pointer. Keep this complete consumer fixture in its own provider
            // lifetime, even when files in another project reuse their page.
            name: "dictation",
            include: ["tests/visual/dictation-panel.visual.tsx"],
            browser: {
              enabled: true,
              commands: {
                sheetInput,
                formViewport,
                formConsumerStyles,
                dictationPointer,
                dictationThemeStyles,
                dictationMotion,
                rankTouch,
              },
              provider: chromiumProvider({}),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            // A failure screenshot in another file changes Chromium's used
            // monospace fallback even after that file restores its DOM/viewport.
            // Keep incumbent subject pixels in a separate browser process (#879).
            name: "subjects",
            include: ["tests/visual/subjects.visual.tsx"],
            browser: {
              enabled: true,
              commands: { formViewport },
              provider: chromiumProvider({}),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            // Consumer styles, viewport changes and font fallback must not
            // share the kit baseline project's browser process.
            name: "module-settings",
            include: ["tests/visual/module-settings.visual.tsx"],
            browser: {
              enabled: true,
              commands: {
                formViewport,
                formConsumerStyles,
                moduleSettingsScreenshot,
                moduleSettingsImportGate,
              },
              provider: chromiumProvider({}),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "rank-footer-touch",
            include: ["tests/visual/rank-footer-touch.visual.tsx"],
            browser: {
              enabled: true,
              commands: { rankTouch, rankFooterFonts, rankFooterDrag, rankFooterCapture },
              provider: chromiumProvider({ contextOptions: { hasTouch: true } }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
        {
          extends: true,
          test: {
            name: "keyboard-hints-live",
            include: ["../ui-react/tests/browser/keyboard-hints.pointer.tsx"],
            provide: {
              railPointer: "fine",
              keyboardHintsLive: true,
              expectedReducedMotion: "reduce" as const,
            },
            browser: {
              enabled: true,
              commands: { keyboardHintsLive },
              provider: chromiumProvider({ contextOptions: { reducedMotion: "reduce" } }),
              headless: true,
              instances: [{ browser: "chromium" }],
            },
          },
        },
      ],
    },
  }),
);
