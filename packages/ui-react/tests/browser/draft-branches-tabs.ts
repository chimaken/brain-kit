/**
 * The two-tab draft-branch scene the draft-branches*.offline.tsx specs share
 * (#1254, split by #5266): the stored rows and visible view a tab reports, the
 * two texts that diverge, and the divergent tabs most review cases start from.
 * Each tab is an offline scene page (`offline/scenes/draft-branches.scene.tsx`)
 * that closes when its test finishes.
 */
import type { SceneHandle } from "./offline/scene.ts";
import { openOwnedScene } from "./harness.js";

export type Row = {
  key: string;
  value: {
    draftId: string;
    sessionId: string | null;
    text: string;
    attachments: Array<{ data: string }>;
  };
};
export type View = {
  id: string;
  text: string;
  session: string | null;
  selection: number[];
  focused: boolean;
  notice: string;
  failed: boolean;
  width: number;
  overflow: boolean;
  sendDisabled: boolean;
  sendCount: number;
  images: Row["value"]["attachments"];
  action: { width: number; height: number };
};
export const ORIGINAL = "Penelope keeps the loom order.";
export const INCOMING = "Telemachus checks the harbour route.";
export const SCENE = new URL("./offline/scenes/draft-branches.scene.tsx", import.meta.url);
export const view = (s: SceneHandle) => s.call<View>("view");
export const rows = (s: SceneHandle) => s.call<Row[]>("rows");

/** Tab `a` saves the original on its session; tab `b` holds the diverging incoming text, unsaved. */
export async function divergent() {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("edit", "Odysseus surveys the fleet.");
  await a.call("save");
  const original = (await view(a)).id;
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("edit", INCOMING, true);
  return { a, b, original };
}

/** Tab `a` saves a new-chat draft; tab `b` diverges from it and sends. */
export async function newChatDivergence() {
  const a = await openOwnedScene(SCENE);
  await a.call("ready", 320, "dark");
  await a.call("navigate", null);
  await a.call("edit", "Odysseus surveys the fleet.");
  await a.call("save");
  const b = await a.sibling();
  await b.call("ready", 320, "dark");
  await a.call("edit", ORIGINAL);
  await a.call("save");
  await b.call("edit", INCOMING);
  await b.call("send", true);
  return { a, b };
}
