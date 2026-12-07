import { createRef, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { FileViewerRaw } from "../../src/components/files/file-viewer-raw.js";
import { CopyButton } from "../../src/components/chat/copy-button.js";
import { MarkdownPre } from "../../src/components/chat/brain-markdown-code.js";
import { MermaidBlock } from "../../src/components/chat/mermaid-block.js";
import { DiagramContent } from "../../../module-diagrams/src/ui.js";
import { rendererSpec } from "../../../module-diagrams/tests/fixtures/renderer-fixture.js";
import { ZoomableImage } from "../../src/components/images/zoomable-image.js";
import { SubagentView } from "../../src/components/chat/subagent-view.js";
import { TrackChip } from "../../src/components/chat/track-chip.js";
import { CommandPalette } from "../../src/components/chat/command-palette.js";
import {
  ToolCallTimeline,
  ToolCallTimelineCell,
} from "../../src/components/chat/tool-call-timeline.js";
import { ClampedPre, ToolOutputView } from "../../src/components/chat/tool-views.js";
import type { ToolCall } from "../../src/stores/chat-store.js";
import type { PendingTrack } from "../../src/lib/track-uploads.js";

const output = Array.from({ length: 20 }, (_, i) => `Ithaca provision ${i}`).join("\n");
const tool: ToolCall = {
  id: "rigging",
  name: "Read",
  input: { file_path: "ithaca/rigging.md" },
  inputJson: "{}",
  output,
  status: "complete",
};
const failedTrack = {
  id: "route",
  name: "ithaca.gpx",
  file: new File(["route"], "ithaca.gpx"),
  state: "failed",
  error: "Try again",
} satisfies PendingTrack;
const noop = () => {};

export interface Batch3Control {
  site: string;
  name: string | RegExp;
  view: ReactNode;
  row?: boolean;
  sm?: boolean;
  reveal?: boolean;
  expand?: boolean;
  openTool?: boolean;
  coarseReveal?: boolean;
}

export const batch3Controls: Batch3Control[] = [
  {
    site: "default copy",
    name: "Copy",
    view: (
      <div className="group/copy relative p-16">
        <CopyButton getText={() => output} />
      </div>
    ),
    sm: true,
    reveal: true,
    coarseReveal: true,
  },
  {
    site: "labelled copy",
    name: "Copy file content",
    view: <FileViewerRaw content={output} fileName="ithaca-rigging.md" />,
  },
  {
    site: "code head copy",
    name: "Copy",
    view: (
      <MarkdownPre>
        <code>{output}</code>
      </MarkdownPre>
    ),
  },
  {
    site: "image expand",
    name: "Open image",
    view: (
      <ZoomableImage
        src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='100'/%3E"
        alt="Ithaca route"
      />
    ),
    sm: true,
    reveal: true,
  },
  ...["Open diagram", "Share diagram", "Show source", "Copy"].map((name) => ({
    site: `diagram ${name}`,
    name,
    view: <MermaidBlock source="graph LR; Troy-->Ithaca" />,
    sm: true,
    reveal: true,
  })),
  // #3397: the framed diagram renderer's header actions.
  ...["Open diagram", "Share diagram"].map((name) => ({
    site: `framed diagram ${name}`,
    name,
    view: <DiagramContent source={JSON.stringify(rendererSpec)} theme="light" mode="chat" />,
    sm: true,
  })),
  {
    site: "subagent back",
    name: "Back",
    view: <SubagentView spanId="rigging" backRef={createRef<HTMLButtonElement>()} />,
    sm: true,
  },
  {
    site: "track retry",
    name: "Retry ithaca.gpx",
    view: <TrackChip track={failedTrack} onRetry={noop} onRemove={noop} />,
  },
  {
    site: "track remove",
    name: "Remove ithaca.gpx",
    view: <TrackChip track={failedTrack} onRetry={noop} onRemove={noop} />,
  },
  {
    site: "command row",
    name: /\/sync Sync brain repository/,
    view: (
      <div className="relative mt-24">
        <CommandPalette filter="sync" onSelect={noop} />
      </div>
    ),
    row: true,
  },
  {
    site: "timeline summary",
    name: /1 step/,
    view: <ToolCallTimeline toolCalls={[tool]} onApproval={noop} />,
    row: true,
  },
  {
    site: "timeline header",
    name: /Read/,
    view: <ToolCallTimeline toolCalls={[tool]} onApproval={noop} live />,
    row: true,
  },
  {
    site: "timeline subagent row",
    name: /^Inspect rigging/,
    view: (
      <ToolCallTimeline
        toolCalls={[
          {
            ...tool,
            id: "rigging-agent",
            name: "Agent",
            input: { description: "Inspect rigging" },
          },
        ]}
        onApproval={noop}
        live
      />
    ),
    row: true,
  },
  {
    site: "timeline output copy",
    name: "Copy output",
    view: <ToolCallTimeline toolCalls={[tool]} onApproval={noop} live />,
    sm: true,
    openTool: true,
  },
  {
    site: "timeline hide",
    name: "Hide steps",
    view: <ToolCallTimeline toolCalls={[tool]} onApproval={noop} />,
    expand: true,
  },
  {
    site: "timeline cell hide",
    name: "Hide steps",
    view: (
      <ToolCallTimelineCell
        toolCalls={[tool]}
        toolIndex={0}
        live={false}
        collapsed={false}
        onCollapse={noop}
        onExpand={noop}
        onApproval={noop}
      />
    ),
  },
  { site: "clamped output", name: "Show all (20 lines)", view: <ClampedPre text={output} /> },
  {
    site: "clamped prose",
    name: "Show all (20 lines)",
    view: <ToolOutputView tool={{ ...tool, name: "Agent" }} />,
  },
  { site: "read disclosure", name: "20 lines read", view: <ToolOutputView tool={tool} /> },
];

export async function mountBatch3Control(ctx: TestContext, theme: string, control: Batch3Control) {
  const beforeTheme = document.documentElement.dataset.theme;
  const ui = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  const span = {
    spanId: "rigging-agent",
    runId: "crossing",
    kind: "subagent" as const,
    origin: "session" as const,
    name: "Agent",
    startedAt: Date.UTC(2026, 6, 12, 9, 42),
    endedAt: Date.UTC(2026, 6, 12, 9, 42, 1),
    outcome: "success" as const,
    subagent: { description: "Inspect rigging" },
  };
  ui.stores.activity.setState({
    spans: { crossing: { "rigging-agent": span } },
    spanRun: { "rigging-agent": "crossing" },
  });
  const host = document.createElement("div");
  host.style.cssText =
    "position:relative;width:280px;margin:24px;padding:8px;background:var(--bk-color-surface);color:var(--bk-color-ink)";
  document.body.append(host);
  const renderer = createRoot(host);
  ctx.onTestFinished(() => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    host.remove();
    document.documentElement.dataset.theme = beforeTheme;
  });
  document.documentElement.dataset.theme = theme;
  flushSync(() => renderer.render(<BrainUiProvider root={ui}>{control.view}</BrainUiProvider>));
  if (control.openTool) await userEvent.click(page.getByRole("button", { name: /Read/ }));
  if (control.expand) await userEvent.click(page.getByRole("button", { name: /1 step/ }));
  return page.getByRole("button", { name: control.name, exact: typeof control.name === "string" });
}
