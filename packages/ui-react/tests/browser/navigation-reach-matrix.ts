/**
 * Pure D52 §2 desktop reach matrix definitions shared by the browser
 * `navigation-reach` specs and the keyless Bun matrix test (#5186).
 */

export type Start = "empty" | "occupied" | "sessions" | "actions" | "graph" | "files" | "settings";

export const DESKTOP = [480, 900, 1279, 1280, 1440] as const;

export const wideAt = (width: number) => width >= 1280;

const COLLAPSED_STARTS: Start[] = [
  "empty",
  "occupied",
  "sessions",
  "actions",
  "graph",
  "files",
  "settings",
];
/** From 1280 Sessions is a pane in Chat, not a start of its own. */
const WIDE_STARTS: Start[] = ["empty", "occupied", "actions", "graph", "files", "settings"];

export const startsAt = (width: number): Start[] =>
  wideAt(width) ? WIDE_STARTS : COLLAPSED_STARTS;

/** Every desktop reach target and its palette row label (`null` when not a palette row). */
export const TARGET_PALETTE_LABELS = {
  Chat: "Chat",
  Sessions: "Sessions",
  Actions: "Actions",
  Files: "Files",
  Settings: "Settings",
  Graph: "Graph",
  "New chat": "New chat",
  Search: "Search the brain",
  "Add a note": "Add a note",
  "Daily briefing": "Daily briefing",
  Sync: "Sync the brain",
  Stats: "Brain statistics",
  "Open a session": null,
} as const satisfies Record<string, string | null>;

export type TargetName = keyof typeof TARGET_PALETTE_LABELS;
export const TARGET_NAMES = Object.keys(TARGET_PALETTE_LABELS) as TargetName[];

// Specialized Storage and Hygiene flows have their own real-browser proof;
// this D52 destination matrix still inventories both keyless palette rows.
export const PALETTE_ROWS = [
  ...Object.values(TARGET_PALETTE_LABELS).flatMap((label) => (label ? [label] : [])),
  "Storage",
  "Start hygiene review",
];

/**
 * D52 §2's desktop tables, as counts per start. Collapsed is 480–899,
 * expanded 900–1279 (the briefing is one press from anywhere), and 1280 up.
 * `Open a session` is not a row of the two narrower tables; its count there
 * is Sessions (1) and the row (1), as their "any destination" row implies.
 */
export function allowed(target: string, start: Start, width: number): number {
  const current: Partial<Record<string, Start>> = {
    Sessions: "sessions",
    Actions: "actions",
    Files: "files",
    Settings: "settings",
  };
  const chatStart = start === "empty" || start === "occupied";
  if (wideAt(width)) {
    switch (target) {
      case "Chat":
        return chatStart ? 0 : 1;
      case "Sessions":
      case "Actions":
      case "Files":
      case "Settings":
        return current[target] === start ? 0 : 1;
      case "Graph":
        return start === "graph" ? 0 : 2;
      case "New chat":
        return start === "empty" ? 0 : start === "occupied" ? 1 : 2;
      case "Search":
      case "Add a note":
      case "Daily briefing":
        return 1;
      case "Sync":
      case "Stats":
        return 2;
      case "Open a session":
        return chatStart ? 1 : 2;
    }
  }
  switch (target) {
    case "Chat":
      return chatStart ? 0 : 1;
    case "Sessions":
    case "Actions":
    case "Files":
    case "Settings":
      return current[target] === start ? 0 : 1;
    case "Graph":
      return start === "graph" ? 0 : 2;
    case "New chat":
      return start === "empty" ? 0 : start === "occupied" || start === "sessions" ? 1 : 2;
    case "Search":
    case "Add a note":
      return 1;
    case "Daily briefing":
      return width >= 900 || start === "empty" ? 1 : 2;
    case "Sync":
    case "Stats":
      return 2;
    case "Open a session":
      return start === "sessions" ? 1 : 2;
  }
  throw new Error(`no count for ${target}`);
}
