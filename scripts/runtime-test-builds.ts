/** Fixed runtime consumers; this table never narrows Bun's test discovery. */
import { existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const runtimeTestBuilds: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  [
    "answer-delivery",
    "approval-recovery",
    "artifact-recovery",
    "attachment-read",
    "association-signout",
    "auth-expiry",
    "chat-focus",
    "connection-continuity",
    "dictation-selection",
    "draft",
    "ended-question",
    "external-speech",
    "html-preview",
    "live-service",
    "local-work",
    "parallel-sessions",
    "passkey-login",
    "persona-settings",
    "scratch-links",
    "start-card",
    "tracker",
    "turn-journal",
    "untrusted-marks",
  ].map((name) => [
    `packages/ui-react/tests/${name}-runtime.test.ts`,
    ["ui-react", "ui-server", "core"],
  ]),
);
const special: Readonly<Record<string, readonly string[]>> = {
  "packages/ui-react/tests/haiku-model-runtime.test.ts": ["ui-react"],
  "packages/ui-react/tests/share-draft-runtime.test.ts": ["ui-sdk"],
};
export const runtimeBuildInventory = { ...runtimeTestBuilds, ...special };

/** Paths are already parsed by the wrapper's value-aware Bun argument parser. */
export function runtimeBrowserSelection(
  root: string,
  cwd: string,
  paths: readonly string[],
): string[] {
  const selected = new Set<string>();
  for (const file of [
    ...Object.keys(runtimeBuildInventory),
    "packages/ui-react/tests/browser-rejection-runtime.test.ts",
  ]) {
    if (!existsSync(join(root, file))) continue;
    const absolute = join(root, file);
    if (
      paths.some((path) => {
        if (isAbsolute(path) || path.startsWith(".")) {
          const target = resolve(cwd, path);
          return absolute === target || absolute.startsWith(`${target}/`);
        }
        return absolute.includes(path);
      })
    )
      selected.add(file);
  }
  return [...selected];
}

/** Browser protocol controls need an online indicator but no package build. */
export function runtimeBuildSelection(
  root: string,
  cwd: string,
  paths: readonly string[],
): string[] {
  return [
    ...new Set(
      runtimeBrowserSelection(root, cwd, paths).flatMap(
        (file) => runtimeBuildInventory[file] ?? [],
      ),
    ),
  ];
}
