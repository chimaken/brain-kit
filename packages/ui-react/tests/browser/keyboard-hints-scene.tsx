import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Composer, SideRail as KitSideRail } from "@schlessera/brain-ui-kit";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { useUIStore } from "../../src/stores/ui-store.js";
import { SideRail } from "../../src/components/layout/side-rail.js";
import { DesktopPalette } from "../../src/components/layout/desktop-palette.js";
import { MobileTabBar } from "../../src/components/layout/mobile-tab-bar.js";
import { FilePanel } from "../../src/components/files/file-panel.js";
import {
  diffAndRestoreStorage,
  snapshotStorage,
} from "../../../ui-kit/tests/visual/browser-isolation-helpers.ts";

export function captureKeyboardHintsIsolation() {
  const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reducedMotion()) throw new Error("Keyboard hints live context requires reduced motion");
  const local = snapshotStorage(localStorage);
  const session = snapshotStorage(sessionStorage);
  return () => ({
    localStorage: diffAndRestoreStorage(localStorage, local),
    sessionStorage: diffAndRestoreStorage(sessionStorage, session),
    reducedMotion: reducedMotion(),
    viewport: { width: innerWidth, height: innerHeight },
  });
}

function Scene() {
  const files = useUIStore((s) => s.filePanelOpen);
  const close = useUIStore((s) => s.setFilePanelOpen);
  return (
    <>
      <SideRail />
      <DesktopPalette />
      <MobileTabBar />
      <FilePanel open={files} onClose={() => close(false)} />
    </>
  );
}

export function mountKeyboardHints(host: HTMLElement) {
  const ui = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      const path = new URL(String(url), location.origin).searchParams.get("path");
      return Response.json({ path, kind: "markdown", content: "# Return to Ithaca", size: 18 });
    },
  });
  ui.stores.file.setState({
    dirCache: {
      "": [
        { name: "return.md", path: "voyage/return.md", type: "file" },
        { name: "circe.md", path: "people/circe.md", type: "file" },
      ],
    },
  });
  const renderer = createRoot(host);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <Scene />
        <Composer value="" onSend={() => {}} />
      </BrainUiProvider>,
    ),
  );
  return { ui, renderer };
}

export function renderStandaloneHintRail(renderer: ReturnType<typeof createRoot>) {
  flushSync(() =>
    renderer.render(
      <KitSideRail
        expanded
        items={[{ icon: "files", label: "Ithaca", shortcut: "⌘9" }]}
        spendPct={null}
        hint={null}
      />,
    ),
  );
}
