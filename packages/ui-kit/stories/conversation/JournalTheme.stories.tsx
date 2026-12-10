import preview from "#.storybook/preview";
import { standInField } from "../_stand-ins.js";
import { atWidth, viewportAt } from "../_viewports.js";
import { useEffect, useState } from "react";
import { expect, fn, waitFor, within } from "storybook/test";
import type {
  TurnJournalDetails,
  TurnJournalSummary,
  TurnJournalChange,
} from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../../ui-react/src/root-context.js";
import { createBrainUiRoot } from "../../../ui-react/src/root.js";
import { TurnJournal } from "../../../ui-react/src/components/chat/turn-journal.js";
import {
  ConsumerDocument,
  consumerViewport,
  painted,
  bounds,
  accessible,
  target,
} from "./_consumer-parity.js";

const turnId = "odysseus-journal";
const skill = ".claude/skills/voyage-log/SKILL.md";
const summary: TurnJournalSummary = {
  state: "complete",
  changedFiles: 3,
  steeringFiles: 1,
  keptFiles: 3,
  costUsd: null,
  costIsEstimate: null,
  profile: "governed",
  actor: "interactive",
  model: null,
  policyHash: null,
  sharedAttribution: true,
  observedAt: Date.UTC(2026, 6, 12),
  configurationCoverage: "incomplete",
};
const version = {
  kind: "file" as const,
  mode: 420,
  bytes: 32,
  hash: "odysseus-retained",
  ignored: false,
};
const observations = [3, 4].map((sequence) => ({ turnId, sequence, side: "after" as const }));
const changes: TurnJournalChange[] = [
  {
    sequence: 1,
    path: skill,
    scope: "",
    class: "steering",
    actor: "agent",
    before: version,
    after: version,
    overlappingTurnIds: [],
    tainted: true,
    taintSourceEventId: 7,
  },
  {
    sequence: 2,
    path: "notes/voyage.md",
    scope: "",
    class: "content",
    actor: "agent",
    before: version,
    after: version,
    overlappingTurnIds: [],
  },
  ...observations.map(({ sequence }) => ({
    sequence,
    path: "notes/crossing.md",
    scope: "",
    class: "content" as const,
    actor: "agent" as const,
    before: version,
    after: version,
    overlappingTurnIds: ["athena-journal"],
    conflict: { versions: observations, latest: observations[1]! },
  })),
];
const details: TurnJournalDetails = {
  turnId,
  sessionId: "ithaca",
  summary,
  changes,
  missing: ["ithaca", "pylos"].map((name) => ({
    path: `workspaces/${name}/brain.config.ts`,
    reason: "configuration_inputs_not_fully_identified" as const,
  })),
  outwardActions: ["approved", "declined"].map((decision, i) => ({
    id: i + 1,
    at: summary.observedAt!,
    tool: "Bash",
    action: "git_push",
    target: "github.com/odysseus/voyage.git",
    decision: decision as "approved" | "declined",
    historyRewrite: false,
    revertible: false,
  })),
};
// #4216: the journal's two Google classes, reversible calls in their own section
// and irreversible ones with the outward receipts, in the operation's words.
const draft = "r-8f2c41d9e0b7a6c5";
// The longest draft id Gmail's pattern admits: a letter, a hyphen and 24 digits.
const longestDraft = `r-${"12072026".repeat(3)}`;
const google = (
  id: number,
  operation: string,
  decision: "allowed" | "approved" | "declined",
  target: string,
  tainted: boolean,
  admission: "session_allowance" | null,
) => ({
  id,
  at: summary.observedAt!,
  callId: `call-${id}`,
  tool: "brain_google_gmail",
  operation,
  effect: "reversible" as const,
  target,
  tainted,
  decision,
  admission,
  revertible: false as const,
  undoAvailable: false as const,
});
const googleDetails: TurnJournalDetails = {
  ...details,
  googleActions: [
    google(11, "gmail.modify", "allowed", "gmail.modify", true, "session_allowance"),
    google(12, "gmail.draft.save", "approved", draft, true, null),
    google(13, "gmail.modify", "declined", "gmail.modify", true, null),
  ],
  outwardActions: [
    ...(["approved", "refused"] as const).map((decision, i) => ({
      id: 21 + i,
      at: summary.observedAt!,
      tool: "brain_google_gmail",
      action: "google_write" as const,
      target: i ? "gmail.trash" : draft,
      decision,
      historyRewrite: false,
      revertible: false as const,
      google: {
        callId: `call-${21 + i}`,
        operation: i ? "gmail.trash" : "gmail.draft.send",
        effect: "irreversible" as const,
      },
    })),
    {
      id: 24,
      at: summary.observedAt!,
      tool: "brain_google_gmail",
      action: "google_write" as const,
      target: longestDraft,
      decision: "approved" as const,
      historyRewrite: false,
      revertible: false as const,
      google: { callId: "call-24", operation: "gmail.draft.save", effect: "irreversible" as const },
    },
    ...details.outwardActions!,
  ],
};

function JournalTheme({
  onOperation,
  withGoogle = false,
}: {
  width: number;
  onOperation: (body: unknown) => void;
  withGoogle?: boolean;
}) {
  const [root] = useState(() => {
    const root = createBrainUiRoot({
      storage: null,
      request: async (input, init) => {
        const url = new URL(String(input), location.href);
        if (url.pathname.endsWith("/journal"))
          return Response.json(withGoogle ? googleDetails : details);
        if (url.pathname.endsWith("/preview"))
          return Response.json({
            inline: true,
            before: "Ithaca\r\n",
            after: url.pathname.includes("/1/")
              ? "Athena reviews the crossing.\n"
              : "Athena charts the return.\r\n",
          });
        if (url.pathname.endsWith("/plan"))
          return Response.json({
            turnId,
            action: url.searchParams.get("action") ?? "revert",
            paths:
              url.searchParams.get("action") === "restore"
                ? []
                : changes.slice(0, 2).map((change) => ({
                    path: change.path,
                    state: "eligible",
                    reason: null,
                    quarantined: false,
                  })),
          });
        if (url.pathname.endsWith("/revert") && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          onOperation(body);
          return Response.json({
            id: body.id,
            sourceTurnId: turnId,
            journalTurnId: "odysseus-operation",
            action: body.action,
            state: "complete",
            undoAvailable: true,
            error: null,
            paths: [{ path: body.path, state: "restored", reason: null, quarantined: false }],
            ...(body.version
              ? {
                  resolution: {
                    path: body.path,
                    version: body.version,
                    expected: body.expected,
                    otherVersion: body.otherVersion,
                  },
                }
              : {}),
          });
        }
        if (url.pathname.endsWith("/revert")) return Response.json({ receipt: null });
        throw new Error(`Unexpected journal fixture request: ${url.pathname}`);
      },
    });
    root.stores.chat.getState().setActiveSession("ithaca");
    return root;
  });
  useEffect(() => () => root.dispose(), [root]);
  return (
    <ConsumerDocument>
      <BrainUiProvider root={root}>
        <h1>The voyage</h1>
        <h2>Turn receipt</h2>
        <textarea
          aria-label="Message"
          defaultValue="Ask Penelope about the shroud."
          style={standInField}
        />
        <TurnJournal turnId={turnId} summary={summary} />
      </BrainUiProvider>
    </ConsumerDocument>
  );
}
const meta = preview.meta({
  title: "Conversation/Journal theme",
  component: JournalTheme,
  parameters: { layout: "fullscreen" },
  beforeEach: consumerViewport,
  args: { width: 320, onOperation: fn() },
  globals: viewportAt(320),
});
export const Phone = meta.story({
  play: async ({ args, userEvent, globals }) => {
    await painted(args.width, globals.theme);
    const screen = within(document.body);
    const disclosure = screen.getByRole("button", { name: /3 changed files/ });
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(disclosure).toHaveTextContent("1 steering");
    await expect(screen.queryByRole("heading", { name: "Steering" })).toBeNull();
    await target(disclosure, "journal disclosure");
    await bounds(disclosure, "journal disclosure");
    disclosure.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Review notes/voyage.md" });
    const groups = [...document.querySelectorAll("[data-turn-journal] section h3")].map(
      (node) => node.textContent,
    );
    await expect(groups.indexOf("Steering")).toBeLessThan(groups.indexOf("Content"));
    await expect(
      screen.getByText("Review recommended: recorded untrusted input (source event 7).", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(screen.queryByRole("button", { name: /Revert steering/i })).toBeNull();
    await expect(screen.getByRole("heading", { name: "Outward actions" })).toBeVisible();
    await expect(
      screen.getByText(
        "These receipts record approval, not external completion. External actions are irreversible here; restoring local files cannot undo them.",
      ),
    ).toBeVisible();
    for (const decision of ["Approved", "Declined"])
      await expect(
        screen.getByText(`Git push · ${decision} · github.com/odysseus/voyage.git`),
      ).toBeVisible();
    await expect(screen.queryByRole("button", { name: /Revert.*push/i })).toBeNull();
    await accessible(document.querySelector<HTMLElement>("[data-turn-journal]")!);

    for (const path of ["notes/voyage.md", skill, "notes/crossing.md"]) {
      const trigger = screen.getAllByRole("button", { name: `Review ${path}` })[0]!;
      trigger.focus();
      await userEvent.keyboard("{Enter}");
      const reader = await screen.findByRole("dialog", { name: "Retained change" });
      const content = within(reader);
      await content.findByText(
        path === skill ? "Athena reviews the crossing." : "Athena charts the return.",
        { exact: true },
      );
      await expect(document.activeElement).toBe(content.getByRole("heading", { name: path }));
      await expect(reader.ownerDocument).toBe(document);
      await expect(getComputedStyle(reader).colorScheme).toBe(globals.theme);
      await bounds(reader.querySelector<HTMLElement>(".bk-overlay-surface")!, `${path} reader`);
      await accessible(reader);
      const before = content.getByRole("link", { name: "Download before (32 bytes)" });
      await expect(before).toHaveAttribute("download");
      await expect(before.getAttribute("href")).toContain("/before");
      if (path === skill)
        await expect(
          content.getByText(
            "Review recommended: this steering observation follows recorded untrusted input (source event 7).",
          ),
        ).toBeVisible();
      if (path === "notes/crossing.md") {
        await expect(
          content.getByText(/Distinct versions were observed while turns overlapped/),
        ).toBeVisible();
        const keep = content.getByRole("button", { name: "Keep both observations 3 and 4" });
        await target(keep, "journal conflict");
        await userEvent.click(content.getByRole("button", { name: "Review observation 4" }));
        await content.findByRole("button", { name: "Keep both observations 4 and 3" });
        await expect(content.getByRole("combobox", { name: "Other observed version" })).toHaveValue(
          "3",
        );
        await userEvent.click(
          content.getByRole("button", { name: "Keep both observations 4 and 3" }),
        );
        await waitFor(() =>
          expect(args.onOperation).toHaveBeenLastCalledWith(
            expect.objectContaining({
              action: "keep_both",
              path,
              version: observations[1],
              otherVersion: observations[0],
              expected: observations[1],
            }),
          ),
        );
      } else {
        const revert = await content.findByRole("button", { name: `Revert ${path}` });
        await target(revert, "journal file revert");
        await userEvent.click(revert);
        await waitFor(() =>
          expect(args.onOperation).toHaveBeenLastCalledWith(
            expect.objectContaining({ action: "revert", path }),
          ),
        );
      }
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      // Switching conflict observations changes the selected trigger internally;
      // the component deliberately returns to the original Review control.
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      await expect(screen.getByRole("button", { name: "Undo" })).toBeVisible();
    }
    await expect(args.onOperation).toHaveBeenCalledTimes(3);
    // The configuration coverage family's runtime cells are 320px dark and
    // 1280px light; this owns its badge and inventory paint in both themes.
    const badge = disclosure.querySelector<HTMLElement>("[data-disclosure-badge]")!;
    await expect(
      badge.getBoundingClientRect().width,
      "coverage badge is visible",
    ).toBeGreaterThanOrEqual(13);
    await expect(
      badge.getBoundingClientRect().right,
      "coverage badge outside truncation",
    ).toBeLessThanOrEqual(disclosure.getBoundingClientRect().right);
    const coverage = screen.getByRole("button", {
      name: "Configuration coverage incomplete · 2 inputs not fully identified",
    });
    await expect(
      coverage.getBoundingClientRect().height,
      "coverage disclosure target height",
    ).toBeGreaterThanOrEqual(44);
    coverage.focus();
    await userEvent.keyboard("{Enter}");
    const inventory = await screen.findByRole("region", {
      name: "Configuration inputs not fully identified, 2",
    });
    await expect(within(inventory).getAllByRole("listitem")).toHaveLength(2);
    const search = screen.getByRole("searchbox", { name: "Find a path" });
    await expect(
      search.getBoundingClientRect().height,
      "coverage search target height",
    ).toBeGreaterThanOrEqual(44);
    await userEvent.type(search, "pylos");
    await bounds(inventory, "coverage inventory");
    await accessible(coverage.closest<HTMLElement>("[data-turn-journal]")!);
    // Fixture receipts establish UI dispatch only, never real file restoration.
  },
});
export const Desktop = Phone.extend(atWidth(1280));

export const GooglePhone = meta.story({
  args: { withGoogle: true },
  play: async ({ args, userEvent, globals }) => {
    await painted(args.width, globals.theme);
    const screen = within(document.body);
    const disclosure = screen.getByRole("button", { name: /3 changed files/ });
    disclosure.focus();
    await userEvent.keyboard("{Enter}");
    const reversible = await screen.findByRole("heading", { name: "Reversible Google calls" });
    const outward = screen.getByRole("heading", { name: "Outward actions" });
    await expect(
      reversible.compareDocumentPosition(outward) & Node.DOCUMENT_POSITION_FOLLOWING,
      "reversible calls sit ahead of the outward receipts",
    ).toBeTruthy();
    const section = reversible.closest<HTMLElement>("[data-google-journal-calls]")!;
    await expect([...section.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
      "Gmail label change · Allowed for this chatReview recommended: the chat had read text other people wrote.",
      `Gmail draft save · Approved on its card · ${draft}Review recommended: the chat had read text other people wrote.`,
      "Gmail label change · Declined",
    ]);
    const receipts = [...outward.closest("section")!.querySelectorAll("li")].map((li) =>
      li.textContent?.trim(),
    );
    await expect(receipts.slice(0, 3)).toEqual([
      `Gmail send · Approved · ${draft}`,
      "Gmail trash · Refused",
      `Gmail draft save · Approved · ${longestDraft}`,
    ]);
    const ids = [
      ...outward.closest("section")!.querySelectorAll<HTMLElement>("[data-google-journal-target]"),
    ];
    await expect(ids.map((id) => id.textContent)).toEqual([draft, longestDraft]);
    for (const id of ids) {
      await expect(
        getComputedStyle(id).fontFamily,
        "outward draft ids take the reversible list's mono",
      ).toMatch(/JetBrains Mono/);
      await expect(getComputedStyle(id).fontSize).toBe("11.5px");
      const range = document.createRange();
      range.selectNodeContents(id);
      await expect(
        new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size,
        `${id.textContent} stays whole on one line`,
      ).toBe(1);
    }
    await expect(screen.queryByRole("button", { name: /Revert.*(Gmail|Google)|Undo/ })).toBeNull();
    await bounds(section, "reversible Google calls");
    await bounds(outward.closest<HTMLElement>("section")!, "outward receipts");
    await accessible(document.querySelector<HTMLElement>("[data-turn-journal]")!);
  },
});
export const GoogleDesktop = GooglePhone.extend(atWidth(1280));
