// Render regression tests for screen-reader live-region mount order (#5729):
// Live regions (`role="status"` / `aria-live="polite"`) must mount empty in the
// DOM and receive their initial announcement text in a post-commit mutation so
// assistive technologies announce new pause cards, state-room warnings, and
// live turn-journal completions.
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { useLayoutEffect, type ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import type { ScopeCapReceipt, TurnJournalSummary } from "@schlessera/brain-ui-sdk/protocol";

import { ScopeCapCard } from "../../src/components/chat/scope-cap-card.js";
import { StateRoomNotice } from "../../src/components/chat/state-room-notice.js";
import { TurnJournal } from "../../src/components/chat/turn-journal.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});

function renderWithMountProbe(selector: string, element: ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const commitTexts: string[] = [];
  const observer = new MutationObserver(() => {});
  observer.observe(host, { childList: true, subtree: true, characterData: true });

  function CommitProbe({ children }: { children: ReactNode }) {
    useLayoutEffect(() => {
      const live = host.querySelector(selector);
      commitTexts.push(live?.textContent ?? "<missing>");
    }, []);
    return <>{children}</>;
  }

  const rendered = render(<CommitProbe>{element}</CommitProbe>, { container: host });
  const records = observer.takeRecords();
  observer.disconnect();
  const live = rendered.container.querySelector(selector);
  const liveMutations = records.filter(
    (record) =>
      record.target === live && record.type === "childList" && record.addedNodes.length > 0,
  );
  const finalText = live?.textContent ?? "";
  host.remove();
  return { textAtCommit: commitTexts[0], liveMutations, finalText };
}

test("ScopeCapCard mounts its pause live region empty and populates it after commit", () => {
  const root = createBrainUiRoot({
    storage: null,
    request: async () => new Response(null, { status: 404 }),
  });
  roots.push(root);
  root.stores.chat.setState({ activeSessionId: "ithaca-session" });

  const receipt: ScopeCapReceipt = {
    eventId: "scope-evt-1",
    dimension: "files_changed",
    count: 10,
    cap: 10,
    overshoot: 0,
    newCap: 20,
    observedAt: 1_783_814_400_000,
    frozen: true,
    state: "paused",
  };

  const { textAtCommit, liveMutations, finalText } = renderWithMountProbe(
    'span[role="status"][aria-live="polite"]',
    <BrainUiProvider root={root}>
      <ScopeCapCard sessionId="ithaca-session" turnId="turn-1" receipt={receipt} />
    </BrainUiProvider>,
  );

  expect(textAtCommit).toBe("");
  expect(liveMutations.length).toBeGreaterThan(0);
  expect(finalText).toContain("Turn paused:");
  expect(finalText).toContain("Continue or stop.");
});

test("StateRoomNotice mounts its warning live region empty and populates it after commit", () => {
  const root = createBrainUiRoot({
    storage: null,
    request: async () => new Response(null, { status: 404 }),
  });
  roots.push(root);
  root.stores.chat.setState({ activeSessionId: "ithaca-session" });
  root.stores.chat.getState().setStateRoom("ithaca-session", {
    usedBytes: 900_000,
    allowanceBytes: 1_000_000,
    observedAt: Date.now(),
  });

  const { textAtCommit, liveMutations, finalText } = renderWithMountProbe(
    "[data-state-room-announcement]",
    <BrainUiProvider root={root}>
      <StateRoomNotice onDismissFocus={() => {}} />
    </BrainUiProvider>,
  );

  expect(textAtCommit).toBe("");
  expect(liveMutations.length).toBeGreaterThan(0);
  expect(finalText.length).toBeGreaterThan(0);
});

test("TurnJournal mounts its live region empty and populates it after commit", () => {
  const root = createBrainUiRoot({
    storage: null,
    request: async () => new Response(null, { status: 404 }),
  });
  roots.push(root);
  root.stores.chat.setState({ activeSessionId: "ithaca-session" });

  const summary: TurnJournalSummary = {
    state: "complete",
    changedFiles: 2,
    steeringFiles: 0,
    keptFiles: 2,
    costUsd: 0.04,
    costIsEstimate: false,
    profile: "governed",
    actor: "interactive",
    model: "claude-sonnet",
    policyHash: "abc123",
    sharedAttribution: false,
    observedAt: 1_783_814_400_000,
  };

  const { textAtCommit, liveMutations, finalText } = renderWithMountProbe(
    'span[role="status"][aria-live="polite"]',
    <BrainUiProvider root={root}>
      <TurnJournal turnId="turn-2" summary={summary} live />
    </BrainUiProvider>,
  );

  expect(textAtCommit).toBe("");
  expect(liveMutations.length).toBeGreaterThan(0);
  expect(finalText).toContain("Turn journal:");
});
