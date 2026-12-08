import { useLayoutEffect, type ReactNode } from "react";
import { createBrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
/**
 * Security Settings transition model (review round 2).
 * Review = a host-prepared exact-byte proposal, with no publication yet.
 * Unknown outcomes are retained as unknown when their editor is left.
 *
 * T01–T03 pointer-reach checks live in `hit-reach.trust-settings.pointer.tsx`
 * (`rail-fine` + `rail-coarse`); T04–T23 state-machine, auth, remount, and
 * Security pane tests run 1x here in `ui-react-layout` (#5188).
 *
 * | ID | From | Event / evidence | To / invariant |
 * | T01 | idle | owner + capability, Add/Edit/Remove | draft |
 * | T02 | draft | prepare succeeds | preparing -> review (prepared) |
 * | T03 | review | Save + proved receipt | committing -> idle, fresh facts |
 * | T04 | draft/review | Cancel | idle, focus returns |
 * | T05 | committing | reply lost | uncertain, no replay |
 * | T06 | uncertain | proved receipt | idle, truthful current rule |
 * | T07 | review/uncertain | host-proved expired prepared/not_published (not browser clock) | draft |
 * | T08 | uncertain | unknown receipt, including expired | uncertain |
 * | T09 | uncertain | receipt permanently 404 | receipt-lost |
 * | T10 | uncertain/receipt-lost | Leave as outcome unknown | idle + unknown notice |
 * | T11 | draft/review/uncertain/receipt-lost | read denied (401/403) | idle, no protected draft/bytes; dispatched saves stay unknown |
 * | T12 | any | auth epoch/root replaced | idle, no protected state; same-root unknown count retained |
 * | T13 | preparing/review or committing/uncertain/receipt-lost | readable but owner unavailable | preparing/review -> draft; dispatched saves drop private review and keep Check save receipt for owner return |
 * | T14 | any edit | read unavailable then recovers | suspended writes -> same edit; preparing -> draft, committing -> uncertain |
 * | T15 | draft/review | required enforcement withdrawn | same edit, writes disabled |
 * | T16 | capability-blocked | required enforcement restored | same intent, writes enabled |
 * | T17 | draft | unrelated revision; selected bytes + instance unchanged | refresh base, preserve intent |
 * | T18 | draft | selected bytes/instance changed or disappeared | conflict, explicit re-selection |
 * | T19 | preparing/review | policy base changes | draft, discard stale preview/reply |
 * | T20 | removal draft/review | enforcement withdrawn | revocation remains available |
 * | T21 | any edit | responsive remount | preserve edit; preparing -> draft, committing -> uncertain |
 * | T22 | any readable state | list refresh / Save | refresh enforcing facts, no stale current claim |
 * | T23 | committing / receipt lookup pending | Leave as outcome unknown | idle + unknown notice; late reply fenced |
 */
import { expect, test, vi, type TestContext } from "vitest";
import { page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { PasskeyList } from "../../src/components/settings/passkey-list.js";
import { SettingsPanel } from "../../src/components/settings/settings-panel.js";
import { TrustSettingsSection } from "../../src/components/settings/trust-settings-section.js";
import type { AgentPolicyRead } from "@schlessera/brain-ui-sdk/protocol";
import type { TrustChange, TrustRule, TrustSettingsRead } from "../../src/lib/trust-settings.js";
import { button, rule, trustScene } from "./trust-settings-fixture.js";

const scene = (
  ctx: TestContext,
  width: number,
  theme: string,
  rules: TrustRule[] = [],
  policy?: Partial<AgentPolicyRead>,
) => trustScene(ctx, width, theme, rules, { checkPointerPremise: false, policy });

for (const width of [320, 1280])
  for (const theme of ["dark", "light"]) {
    test(`T05 T06 T21 trust stale base, remount and lost save never discard or republish at ${width} ${theme}`, async (ctx) => {
      const s = await scene(ctx, width, theme);
      await button("Add origin").click();
      await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
      s.stale(true);
      await button("Review change").click();
      await expect.element(page.getByRole("alert")).toHaveTextContent("stale_base");
      s.draw(null);
      s.draw(<TrustSettingsSection active />);
      await expect
        .element(page.getByLabelText("Origin", { exact: true }))
        .toHaveValue("https://example.org");
      s.stale(false);
      await button("Refresh base").click();
      await button("Review change").click();
      s.loseReply();
      await button("Save rule").click();
      await expect.element(button("Check save receipt")).toBeVisible();
      s.draw(null);
      s.draw(<TrustSettingsSection active />);
      await button("Check save receipt").click();
      await expect.element(button("Edit https://example.org:443")).toBeVisible();
      expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
    });
  }
test("read-only, missing capability, invalid policy and auth loss never expose mutation", async (ctx) => {
  const s = await scene(ctx, 320, "light", [
    rule,
    {
      ...rule,
      id: "argo",
      selector: { kind: "github_owner", host: "github.com", owner: "odysseus", ownerId: "12" },
    },
  ]);
  await expect.element(button("Add repository or organization")).toBeDisabled();
  expect(s.host.textContent).toContain("includes future repositories");
  await button("Add origin").click();
  await page.getByLabelText("Label", { exact: true }).fill("Private draft");
  s.setRead({ mutationAllowed: false, error: "policy_unavailable" });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Review change")).toBeDisabled();
  await expect.element(page.getByLabelText("Label", { exact: true })).toHaveValue("Private draft");
  expect(s.host.textContent).toContain("last-valid rules");
  flushSync(() => {
    void s.ui.authLock.expire("revoked");
  });
  await expect.poll(() => s.host.querySelectorAll("input").length).toBe(0);
});

test("duplicate canonical targets stay actionable and cancel returns focus", async (ctx) => {
  const s = await scene(ctx, 320, "dark", [rule]);
  await button("Add origin").click();
  await page.getByLabelText("Origin", { exact: true }).fill("https://EXAMPLE.org/");
  await button("Review change").click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("already has a rule");
  await button("Cancel").click();
  await expect
    .poll(
      () =>
        document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent,
    )
    .toContain("Add origin");
  expect(s.calls.filter((c) => c.path.endsWith("/prepare"))).toHaveLength(0);
});

test("mixed-version hosts are read-only and tunnel scope never looks like HTTPS", async (ctx) => {
  const s = await scene(ctx, 320, "light", [
    { ...rule, selector: { kind: "tunnel_authority", host: "example.org", port: 443 } },
  ]);
  expect(s.host.textContent).toContain("opaque tunnel");
  expect(s.host.textContent).toContain("not verified HTTPS");
  s.setRead({ mutationAllowed: undefined });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Add origin")).toBeDisabled();
  expect(s.host.textContent).toContain("Read-only");
  expect(s.calls.filter((c) => c.path.endsWith("/prepare"))).toHaveLength(0);
});

test("T04 keyboard review and cancel retain focus without changing the policy", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  (button("Add origin").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement?.textContent).toBe("Review exact policy change");
  (button("Cancel").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => document.activeElement?.textContent).toContain("Add origin");
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(0);
});

test("T03 T04 keyboard proved save restores focus to the returning Add or Edit control and falls back to the trust heading on removal or failed reload", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  const heading = () =>
    page.getByRole("heading", { name: "Source trust and data sending", exact: true }).element();

  // 1. Proved origin create returns focus to Add origin after reload.
  (button("Add origin").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Ithaca");
  await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Edit https://example.org:443")).toBeVisible();
  expect(document.activeElement).toBe(button("Add origin").element());

  // 2. Proved origin edit does not focus the heading prematurely while reloading and returns focus to the returning Edit control.
  (button("Edit https://example.org:443").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Home harbor");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  s.holdList();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("No trust policy loaded.", { exact: true })).toBeVisible();
  expect(document.activeElement).not.toBe(heading());
  s.releaseList();
  await expect.poll(() => s.host.textContent).toContain("Home harbor");
  expect(document.activeElement).toBe(button("Edit https://example.org:443").element());

  // 3. Proved repository create returns focus to Add repository or organization.
  s.setRead({
    capabilities: {
      originRules: true,
      recipientRules: true,
      repositoryRules: true,
      repositoryIdentity: true,
      readOnlyReason: null,
    },
  });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Add repository or organization")).toBeEnabled();
  (button("Add repository or organization").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Navigation");
  await page.getByLabelText("GitHub owner/repository", { exact: true }).fill("Odysseus/Navigation");
  await page
    .getByLabelText("Stable provider ID (verified independently by the host)", { exact: true })
    .fill("12");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  const repoTarget = "github.com/odysseus/navigation · repository ID 12";
  await expect.element(button(`Edit ${repoTarget}`)).toBeVisible();
  expect(document.activeElement).toBe(button("Add repository or organization").element());

  // 4. Proved repository edit returns focus to the returning repository Edit control.
  (button(`Edit ${repoTarget}`).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Argo");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => s.host.textContent).toContain("Argo");
  expect(document.activeElement).toBe(button(`Edit ${repoTarget}`).element());

  // 5. Proved removal moves focus to the trust heading after reload.
  (button("Remove https://example.org:443").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Remove rule")).toBeVisible();
  (button("Remove rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Add origin")).toBeEnabled();
  expect(s.host.textContent).toContain("Current rule: removed");
  expect(document.activeElement).toBe(heading());

  // 6. Failed reload after proved save moves focus to the trust heading.
  (button(`Edit ${repoTarget}`).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Odyssey");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  s.failList(503);
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Trust settings unavailable. No configured rule is confirmed active.");
  await expect.element(page.getByText("No trust policy loaded.", { exact: true })).toBeVisible();
  expect(document.activeElement).toBe(heading());
});

test("T03 T21 proved save reload does not steal focus moved deliberately away while pending", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  const destination = document.createElement("button");
  destination.textContent = "Another destination";
  document.body.append(destination);
  ctx.onTestFinished(() => destination.remove());
  const heading = () =>
    page.getByRole("heading", { name: "Source trust and data sending", exact: true }).element();

  // Focus moved away while post-save reload is pending must not be stolen.
  (button("Add origin").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  s.holdList();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("No trust policy loaded.", { exact: true })).toBeVisible();
  expect(document.activeElement).not.toBe(heading());
  destination.focus();
  expect(document.activeElement).toBe(destination);
  s.releaseList();
  await expect.element(button("Edit https://example.org:443")).toBeVisible();
  await expect.element(button("Add origin")).toBeEnabled();
  expect(document.activeElement).toBe(destination);

  // Focus moved away while commit itself is pending must not be stolen either.
  (button("Edit https://example.org:443").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await page.getByLabelText("Label", { exact: true }).fill("Moved focus harbor");
  (button("Review change").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(button("Save rule")).toBeVisible();
  s.holdCommit();
  (button("Save rule").element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/commit")).length).toBe(2);
  destination.focus();
  expect(document.activeElement).toBe(destination);
  s.releaseCommit();
  await expect.poll(() => s.host.textContent).toContain("Moved focus harbor");
  expect(document.activeElement).toBe(destination);
});

for (const kind of ["github_repository", "github_owner"] as const)
  test(`qualified host exposes bounded ${kind} CRUD without recipient permission`, async (ctx) => {
    const s = await scene(ctx, 320, "light");
    s.setRead({
      capabilities: {
        originRules: true,
        recipientRules: true,
        repositoryRules: true,
        repositoryIdentity: true,
        readOnlyReason: null,
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add repository or organization")).toBeEnabled();
    await button("Add repository or organization").click();
    if (kind === "github_owner")
      await page.getByRole("combobox", { name: /Target type/ }).selectOptions("github_owner");
    await page
      .getByLabelText(kind === "github_owner" ? "GitHub owner" : "GitHub owner/repository", {
        exact: true,
      })
      .fill(kind === "github_owner" ? "Odysseus" : "Odysseus/Navigation.git");
    await page
      .getByLabelText("Stable provider ID (verified independently by the host)", { exact: true })
      .fill("12");
    await expect
      .element(page.getByRole("checkbox", { name: /Allow sending data while restricted/ }))
      .toBeDisabled();
    if (kind === "github_owner")
      expect(s.host.textContent).toContain("includes present and future repositories");
    await button("Review change").click();
    const prepared = s.calls.find((c) => c.path.endsWith("/prepare"))!.body!.change as TrustChange;
    expect(prepared).toMatchObject({
      action: "create",
      rule: {
        incomingContent: true,
        recipientWhileRestricted: false,
        selector: { kind, owner: "odysseus" },
      },
    });
    await button("Save rule").click();
    const target =
      kind === "github_owner"
        ? "github.com/odysseus · owner ID 12 · includes future repositories"
        : "github.com/odysseus/navigation · repository ID 12";
    await button(`Edit ${target}`).click();
    await page.getByLabelText("Label", { exact: true }).fill("Argo");
    await button("Review change").click();
    await button("Save rule").click();
    await expect.poll(() => s.host.textContent).toContain("Argo");
    await button(`Remove ${target}`).click();
    await button("Review change").click();
    await button("Remove rule").click();
    await expect.element(button("Add repository or organization")).toBeEnabled();
    expect(s.host.textContent).not.toContain(target);
  });

async function prepared(ctx: TestContext) {
  const s = await scene(ctx, 320, "dark");
  await button("Add origin").click();
  await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
  await button("Review change").click();
  await expect.element(button("Save rule")).toBeVisible();
  return s;
}

test("T13 F2 owner downgrade removes the private review, including a late prepare reply", async (ctx) => {
  const s = await prepared(ctx);
  expect(s.host.querySelector("pre")).not.toBeNull();
  s.setRead({ mutationAllowed: false });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Save rule")).not.toBeInTheDocument();
  expect(s.host.querySelector("pre")).toBeNull();
  s.setRead({ mutationAllowed: true });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Review change")).toBeEnabled();
  s.holdPrepare();
  await button("Review change").click();
  s.setRead({ mutationAllowed: false });
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Review change")).toBeDisabled();
  s.releasePrepare();
  await expect.poll(() => s.host.querySelector("pre")).toBeNull();
});

for (const phase of ["committing", "uncertain", "receipt-lost"] as const)
  test(`T13 readable owner downgrade during ${phase} retains Check save receipt when owner authority returns without replay`, async (ctx) => {
    const s = await prepared(ctx);
    if (phase === "committing") {
      s.holdCommit();
      await button("Save rule").click();
      await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/commit")).length).toBe(1);
    } else {
      s.loseReply();
      await button("Save rule").click();
      await expect.element(button("Check save receipt")).toBeVisible();
      if (phase === "receipt-lost") {
        s.failReceipt(404);
        await button("Check save receipt").click();
      }
    }

    s.setRead({ mutationAllowed: false });
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.textContent).toContain("Read-only.");
    expect(s.host.querySelector("pre")).toBeNull();
    await expect.element(button("Review change")).not.toBeInTheDocument();
    await expect.element(button("Save rule")).not.toBeInTheDocument();
    await expect.element(button("Cancel")).toBeDisabled();
    await expect.element(button("Check save receipt")).toBeDisabled();
    await expect.element(button("Leave as outcome unknown")).toBeEnabled();

    if (phase === "committing") {
      s.releaseCommit();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      expect(s.host.textContent).not.toContain("Publication proved");
    }
    if (phase === "receipt-lost") s.failReceipt(0);

    s.setRead({ mutationAllowed: true });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Check save receipt")).toBeEnabled();
    await expect.element(button("Review change")).not.toBeInTheDocument();
    await button("Check save receipt").click();
    await expect.element(button("Edit https://example.org:443")).toBeVisible();
    expect(s.host.textContent).toContain("Publication proved");
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
  });

test("F3 expired prepared reviews recover without replaying a commit", async (ctx) => {
  const s = await prepared(ctx);
  s.expireHostReview();
  await button("Save rule").click();
  await expect.element(button("Cancel")).toBeEnabled();
  await expect.element(button("Review change")).toBeEnabled();
  await expect
    .element(page.getByLabelText("Origin", { exact: true }))
    .toHaveValue("https://example.org");
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
  s.draw(null);
  s.draw(<TrustSettingsSection active />);
  await expect.element(button("Cancel")).toBeEnabled();
});

test("T08 F3 elapsed unknown publication remains uncertain after receipt expiry", async (ctx) => {
  const s = await prepared(ctx);
  s.loseReply();
  await button("Save rule").click();
  await expect.element(button("Check save receipt")).toBeVisible();
  s.unknownExpiredReceipt();
  await button("Check save receipt").click();
  await expect.element(button("Cancel")).toBeDisabled();
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
});

for (const action of ["edit", "remove"] as const)
  test(`F4 refresh never rebases ${action} onto a revoked capability or reused identity`, async (ctx) => {
    const original = { ...rule, recipientWhileRestricted: true };
    const s = await scene(ctx, 320, "light", [original]);
    await button(`${action === "edit" ? "Edit" : "Remove"} https://example.org:443`).click();
    if (action === "edit")
      await page.getByLabelText("Label", { exact: true }).fill("Edited harbor");
    s.setRead({
      revision: "2",
      policyHash: "b".repeat(64),
      rules: [
        {
          ...original,
          recipientWhileRestricted: false,
          ...(action === "remove"
            ? { selector: { ...rule.selector, host: "troy.example.org" } }
            : {}),
        },
      ],
    });
    await button("Refresh base").click();
    await expect.element(button("Review change")).toBeDisabled();
    await expect.element(page.getByRole("alert")).toHaveTextContent("select the current rule");
    if (action === "edit")
      await expect
        .element(page.getByLabelText("Label", { exact: true }))
        .toHaveValue("Edited harbor");
    expect(s.calls.filter((c) => c.path.endsWith("/prepare"))).toHaveLength(0);
  });

for (const status of [403, 503])
  test(`T11 T14 F5 failed ${status} refresh disables cached authority and successful reads clear its error`, async (ctx) => {
    const s = await prepared(ctx);
    s.failList(status);
    window.dispatchEvent(new Event("focus"));
    await expect.element(page.getByRole("alert")).toBeVisible();
    await expect
      .poll(() =>
        button("Save rule")
          .elements()
          .every((node) => node.getAttribute("aria-disabled") === "true"),
      )
      .toBe(true);
    expect(s.host.querySelector("pre")).toBeNull();
    s.failList(0);
    window.dispatchEvent(new Event("focus"));
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    if (status === 403) {
      await expect.element(button("Add origin")).toBeEnabled();
      expect(s.host.querySelector("input")).toBeNull();
    } else
      await expect
        .element(page.getByLabelText("Origin", { exact: true }))
        .toHaveValue("https://example.org");
  });

test("T07 browser clock ahead of host does not reject an unsent review locally while host-marked expiry avoids dispatch", async (ctx) => {
  const s = await prepared(ctx);
  vi.setSystemTime(Date.now() + 900_001);
  await button("Save rule").click();
  await expect.element(button("Edit https://example.org:443")).toBeVisible();
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);

  s.prepareHostExpired();
  await button("Add origin").click();
  await page.getByLabelText("Origin", { exact: true }).fill("https://troy.example.org");
  await button("Review change").click();
  await expect.element(button("Save rule")).toBeVisible();
  await button("Save rule").click();
  await expect.element(button("Review change")).toBeEnabled();
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
});

test("T07 browser clock ahead of host keeps a dispatched save uncertain until host evidence proves expiry", async (ctx) => {
  const s = await prepared(ctx);
  s.loseBeforeCommit();
  await button("Save rule").click();
  await expect.element(button("Check save receipt")).toBeVisible();

  // Browser clock jumps ahead of review.expiresAt while the host has not expired the review.
  vi.setSystemTime(Date.now() + 900_001);
  await button("Check save receipt").click();
  await expect.element(button("Check save receipt")).toBeVisible();
  await expect.element(button("Cancel")).toBeDisabled();
  await expect.element(button("Review change")).not.toBeInTheDocument();
  expect(s.host.textContent).not.toContain("Nothing was published");
  expect(s.host.textContent).not.toContain("Review expired");

  // Older hosts omitting review.expired also stay uncertain rather than trusting browser time.
  s.omitReviewExpired();
  await button("Check save receipt").click();
  await expect.element(button("Check save receipt")).toBeVisible();
  await expect.element(button("Cancel")).toBeDisabled();
  expect(s.host.textContent).not.toContain("Nothing was published");

  // Once host evidence proves the prepared review expired, return safely to draft without replay.
  s.expireHostReview();
  await button("Check save receipt").click();
  await expect.element(button("Review change")).toBeEnabled();
  await expect.element(button("Cancel")).toBeEnabled();
  expect(s.host.textContent).toContain("Nothing was published");
  expect(s.host.textContent).not.toContain("Save is not confirmed");
  await button("Cancel").click();
  expect(s.host.textContent).not.toContain("Save is not confirmed");
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
});

test("T07 browser clock ahead of host stays uncertain until host proves a delayed commit", async (ctx) => {
  const s = await prepared(ctx);
  s.loseBeforeCommit();
  await button("Save rule").click();
  await expect.element(button("Check save receipt")).toBeVisible();

  vi.setSystemTime(Date.now() + 900_001);
  await button("Check save receipt").click();
  await expect.element(button("Check save receipt")).toBeVisible();
  expect(s.host.textContent).not.toContain("Nothing was published");

  s.proveCommitOnHost();
  await button("Check save receipt").click();
  await expect.element(button("Edit https://example.org:443")).toBeVisible();
  expect(s.host.textContent).toContain("Publication proved");
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
});

test("T07 F3 expired prepared receipt proves an interrupted commit can leave review", async (ctx) => {
  const s = await prepared(ctx);
  s.loseBeforeCommit();
  await button("Save rule").click();
  await expect.element(button("Check save receipt")).toBeVisible();
  s.expireHostReview();
  await button("Check save receipt").click();
  await expect.element(button("Review change")).toBeEnabled();
  await expect.element(button("Cancel")).toBeEnabled();
  expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
});

test("F4 even byte-identical ID reuse requires selecting the current rule", async (ctx) => {
  const s = await scene(ctx, 320, "dark", [rule]);
  await button("Remove https://example.org:443").click();
  s.setRead({ revision: "2", rules: [rule], instances: { [rule.id]: "birth-2" } });
  await button("Refresh base").click();
  await expect.element(button("Review change")).toBeDisabled();
  expect(s.calls.filter((c) => c.path.endsWith("/prepare"))).toHaveLength(0);
});

test("F4 ordinary policy hash refresh preserves a label draft at the same trust revision", async (ctx) => {
  const s = await scene(ctx, 320, "dark", [rule]);
  await button("Edit https://example.org:443").click();
  await page.getByLabelText("Label", { exact: true }).fill("Edited harbor");
  s.setRead({ policyHash: "b".repeat(64) });
  await button("Refresh base").click();
  await button("Review change").click();
  await expect.element(button("Save rule")).toBeVisible();
  expect(s.calls.find((c) => c.path.endsWith("/prepare"))!.body).toMatchObject({
    expectedTrustRevision: "0",
    expectedPolicyHash: "b".repeat(64),
    change: { rule: { label: "Edited harbor", recipientWhileRestricted: false } },
  });
});

test("T12 F2 auth loss during a pending list read cannot restore private review or capability", async (ctx) => {
  const s = await prepared(ctx);
  s.holdList();
  window.dispatchEvent(new Event("focus"));
  await expect
    .poll(() => s.calls.filter((c) => c.path.endsWith("/trust-settings")).length)
    .toBeGreaterThan(1);
  flushSync(() => {
    void s.ui.authLock.expire("revoked");
  });
  s.releaseList();
  await expect.poll(() => s.host.querySelectorAll("input, pre").length).toBe(0);
  await expect.element(button("Save rule")).not.toBeInTheDocument();
});

for (const status of [401, 403])
  test(`F2 a denied owner commit ${status} immediately removes private bytes and stale write authority`, async (ctx) => {
    const s = await prepared(ctx);
    s.rejectCommit(status);
    await button("Save rule").click();
    await expect.poll(() => s.host.querySelectorAll("input, pre").length).toBe(0);
    await expect.element(button("Review change")).not.toBeInTheDocument();
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
    expect(s.host.textContent).toContain("outcome remains unknown");
  });

for (const status of [401, 403])
  for (const phase of ["draft", "review", "uncertain", "receipt-lost"] as const)
    test(`T11 F1 denied read ${status} clears protected ${phase} data across remount`, async (ctx) => {
      const s = await scene(ctx, 320, "dark", [rule]);
      await button("Edit https://example.org:443").click();
      await page.getByLabelText("Label", { exact: true }).fill("Protected harbor draft");
      if (phase !== "draft") {
        await button("Review change").click();
        await expect.element(button("Save rule")).toBeVisible();
      }
      if (phase === "uncertain" || phase === "receipt-lost") {
        s.loseBeforeCommit();
        await button("Save rule").click();
        await expect.element(button("Check save receipt")).toBeVisible();
      }
      if (phase === "receipt-lost") {
        s.failReceipt(404);
        await button("Check save receipt").click();
      }
      s.failList(status);
      window.dispatchEvent(new Event("focus"));
      await expect.poll(() => s.host.querySelector('[aria-label="Trust rule editor"]')).toBeNull();
      expect(s.host.textContent).not.toContain("example.org");
      if (phase === "uncertain" || phase === "receipt-lost")
        expect(s.host.textContent).toContain("outcome remains unknown");
      s.draw(null);
      s.draw(<TrustSettingsSection active />);
      await expect.poll(() => s.host.querySelectorAll("input, pre").length).toBe(0);
      if (phase === "uncertain" || phase === "receipt-lost")
        expect(s.host.textContent).toContain("outcome remains unknown");
    });

for (const status of [401, 403])
  test(`F5 denied receipt ${status} retains the unknown outcome after clearing private data`, async (ctx) => {
    const s = await prepared(ctx);
    s.loseBeforeCommit();
    await button("Save rule").click();
    await expect.element(button("Check save receipt")).toBeVisible();
    s.failReceipt(status);
    await button("Check save receipt").click();
    await expect.poll(() => s.host.querySelectorAll("input, pre").length).toBe(0);
    expect(s.host.textContent).toContain("outcome remains unknown");
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
  });

for (const status of [401, 403])
  test(`F5 denied read ${status} retains an already abandoned unknown outcome without counting twice`, async (ctx) => {
    const s = await prepared(ctx);
    s.loseBeforeCommit();
    await button("Save rule").click();
    await expect.element(button("Check save receipt")).toBeVisible();
    await button("Leave as outcome unknown").click();
    await expect.element(button("Add origin")).toBeEnabled();
    await button("Add origin").click();
    s.failList(status);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.querySelectorAll("input, pre").length).toBe(0);
    expect(s.host.textContent).toContain("A previous save outcome remains unknown");
    expect(s.host.textContent).not.toContain("2 save outcomes");
  });

for (const lost of [false, true])
  test(`T09 T10 F2 leaving ${lost ? "receipt-lost" : "uncertain"} retains outcome unknown without replay`, async (ctx) => {
    const s = await prepared(ctx);
    s.loseBeforeCommit();
    await button("Save rule").click();
    await expect.element(button("Check save receipt")).toBeVisible();
    if (lost) {
      s.failReceipt(404);
      await button("Check save receipt").click();
    }
    await button("Leave as outcome unknown").click();
    await expect.element(button("Add origin")).toBeEnabled();
    expect(s.host.textContent).toContain("outcome remains unknown");
    s.draw(null);
    s.draw(<TrustSettingsSection active />);
    await expect.element(button("Add origin")).toBeEnabled();
    expect(s.host.textContent).toContain("outcome remains unknown");
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
  });

for (const phase of ["draft", "review"] as const)
  for (const kind of ["origin", "recipient", "repository"] as const)
    test(`T15 T16 F3 ${kind} capability withdraw/restore preserves ${phase} but fences writes`, async (ctx) => {
      const selected: TrustRule =
        kind === "repository"
          ? {
              ...rule,
              selector: {
                kind: "github_repository",
                host: "github.com",
                owner: "odysseus",
                repository: "navigation",
                repositoryId: "12",
              },
            }
          : { ...rule, recipientWhileRestricted: kind === "recipient" };
      const s = await scene(ctx, 320, "light", [selected]);
      const caps = {
        originRules: true,
        recipientRules: true,
        repositoryRules: true,
        repositoryIdentity: true,
        readOnlyReason: null,
      };
      s.setRead({ capabilities: caps });
      window.dispatchEvent(new Event("focus"));
      const target =
        kind === "repository"
          ? "github.com/odysseus/navigation · repository ID 12"
          : "https://example.org:443";
      await expect.element(button(`Edit ${target}`)).toBeEnabled();
      await button(`Edit ${target}`).click();
      await page.getByLabelText("Label", { exact: true }).fill("Edited harbor");
      if (phase === "review") {
        await button("Review change").click();
        await expect.element(button("Save rule")).toBeVisible();
      }
      const field =
        kind === "origin"
          ? "originRules"
          : kind === "recipient"
            ? "recipientRules"
            : "repositoryRules";
      s.setRead({ capabilities: { ...caps, [field]: false } });
      window.dispatchEvent(new Event("focus"));
      await expect
        .element(button(phase === "draft" ? "Review change" : "Save rule"))
        .toBeDisabled();
      s.setRead({ capabilities: caps });
      window.dispatchEvent(new Event("focus"));
      await expect.element(button(phase === "draft" ? "Review change" : "Save rule")).toBeEnabled();
      await expect
        .element(page.getByLabelText("Label", { exact: true }))
        .toHaveValue("Edited harbor");
    });

test("T17 F4 unrelated trust revision refresh preserves selected label and permission intent", async (ctx) => {
  const s = await scene(ctx, 320, "dark", [rule]);
  await button("Edit https://example.org:443").click();
  await page.getByLabelText("Label", { exact: true }).fill("Edited harbor");
  await page.getByRole("checkbox", { name: /Allow sending data while restricted/ }).click();
  s.setRead({
    revision: "2",
    policyHash: "b".repeat(64),
    rules: [
      rule,
      { ...rule, id: "argo", selector: { ...rule.selector, host: "troy.example.org" } },
    ],
  });
  await button("Refresh base").click();
  await expect.element(button("Review change")).toBeEnabled();
  await button("Review change").click();
  await expect.element(button("Save rule")).toBeVisible();
  expect(s.calls.find((c) => c.path.endsWith("/prepare"))!.body).toMatchObject({
    expectedTrustRevision: "2",
    change: { rule: { label: "Edited harbor", recipientWhileRestricted: true } },
  });
});

for (const trigger of ["focus", "save"] as const)
  test(`T22 F5 ${trigger} refreshes the enforcing policy facts with trust facts`, async (ctx) => {
    const s = await scene(ctx, 320, "dark");
    await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(1);
    if (trigger === "focus") {
      s.setRead({ policyHash: "b".repeat(64) });
      window.dispatchEvent(new Event("focus"));
    } else {
      await button("Add origin").click();
      await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
      await button("Review change").click();
      await button("Save rule").click();
    }
    await expect
      .poll(() => s.host.querySelector("[data-agent-policy]")?.textContent)
      .toContain(`Enforcing version: ${(trigger === "focus" ? "b" : "a").repeat(64)}`);
  });

for (const phase of ["draft", "review", "uncertain", "receipt-lost"] as const)
  test(`T14 unavailable/recovered read preserves ${phase} without stale write authority`, async (ctx) => {
    const s = await scene(ctx, 320, "light", [rule]);
    await button("Edit https://example.org:443").click();
    await page.getByLabelText("Label", { exact: true }).fill("Preserved harbor");
    if (phase !== "draft") {
      await button("Review change").click();
      await expect.element(button("Save rule")).toBeVisible();
    }
    if (phase === "uncertain" || phase === "receipt-lost") {
      s.loseBeforeCommit();
      await button("Save rule").click();
      await expect.element(button("Check save receipt")).toBeVisible();
    }
    if (phase === "receipt-lost") {
      s.failReceipt(404);
      await button("Check save receipt").click();
    }
    s.failList(503);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.textContent).toContain("Trust settings unavailable.");
    expect(s.host.querySelector("pre")).toBeNull();
    s.failList(0);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.textContent).not.toContain("Trust settings unavailable.");
    await expect
      .element(page.getByLabelText("Label", { exact: true }))
      .toHaveValue("Preserved harbor");
    if (phase === "draft" || phase === "review")
      await expect.element(button(phase === "draft" ? "Review change" : "Save rule")).toBeEnabled();
    else await expect.element(button("Leave as outcome unknown")).toBeEnabled();
  });

for (const pending of [false, true])
  test(`T19 base refresh discards ${pending ? "late prepared reply" : "prepared review"} and keeps draft`, async (ctx) => {
    const s = await scene(ctx, 320, "dark", [rule]);
    await button("Edit https://example.org:443").click();
    await page.getByLabelText("Label", { exact: true }).fill("Preserved harbor");
    if (pending) s.holdPrepare();
    await button("Review change").click();
    if (!pending) await expect.element(button("Save rule")).toBeVisible();
    s.setRead({ revision: "2", policyHash: "b".repeat(64) });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Review change")).toBeEnabled();
    if (pending) {
      s.releasePrepare();
      await expect.poll(() => s.prepareReplies()).toBe(1);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    }
    await expect.element(button("Save rule")).not.toBeInTheDocument();
    await expect
      .element(page.getByLabelText("Label", { exact: true }))
      .toHaveValue("Preserved harbor");
    await button("Refresh base").click();
    await button("Review change").click();
    await expect.element(button("Save rule")).toBeVisible();
  });

for (const phase of ["draft", "review"] as const)
  test(`T20 removal ${phase} remains available after enforcement disappears`, async (ctx) => {
    const s = await scene(ctx, 320, "dark", [rule]);
    await button("Remove https://example.org:443").click();
    if (phase === "review") {
      await button("Review change").click();
      await expect.element(button("Remove rule")).toBeVisible();
    }
    s.setRead({
      capabilities: {
        originRules: false,
        recipientRules: false,
        repositoryRules: false,
        repositoryIdentity: false,
        readOnlyReason: "unavailable",
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button(phase === "draft" ? "Review change" : "Remove rule")).toBeEnabled();
    if (phase === "draft") await button("Review change").click();
    s.unavailableCommit();
    await button("Remove rule").click();
    await expect.poll(() => s.host.textContent).toContain("Runtime enforcement unavailable");
    expect(s.host.textContent).toContain("Current rule: removed");
  });

for (const phase of ["preparing", "committing"] as const)
  test(`T21 remount recovers ${phase} without duplicate dispatch`, async (ctx) => {
    const s = await scene(ctx, 320, "light");
    await button("Add origin").click();
    await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
    if (phase === "preparing") s.holdPrepare();
    await button("Review change").click();
    if (phase === "committing") {
      await expect.element(button("Save rule")).toBeVisible();
      s.holdCommit();
      await button("Save rule").click();
    }
    s.draw(null);
    s.draw(<TrustSettingsSection active />);
    if (phase === "preparing") {
      s.releasePrepare();
      await expect.element(button("Review change")).toBeEnabled();
      expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(0);
    } else {
      s.releaseCommit();
      await button("Check save receipt").click();
      await expect.element(button("Add origin")).toBeEnabled();
      expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
    }
  });

test("T18 mixed-version observation gaps never rebase a selected rule across revisions", async (ctx) => {
  const s = await scene(ctx, 320, "light", [rule]);
  s.setRead({ instances: undefined });
  window.dispatchEvent(new Event("focus"));
  await expect
    .poll(() => s.calls.filter((c) => c.path.endsWith("/trust-settings")).length)
    .toBeGreaterThan(1);
  await button("Edit https://example.org:443").click();
  s.setRead({ revision: "2" });
  await button("Refresh base").click();
  await expect.element(button("Review change")).toBeDisabled();
});

test("T22 pending and failed policy facts never label an old hash as enforcing", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  await expect.poll(() => s.host.textContent).toContain("Enforcing version: built-in defaults");
  expect(s.host.textContent).toContain("No policy file. Built-in defaults apply.");
  s.holdPolicy();
  s.setRead({ policyHash: "b".repeat(64) });
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(2);
  expect(s.host.textContent).not.toContain("Enforcing version: built-in defaults");
  expect(s.host.textContent).not.toContain("Built-in defaults apply.");
  expect(s.host.textContent).toContain(
    "No policy file on the last read; current enforcement is refreshing.",
  );
  s.failPolicy(503);
  s.releasePolicy();
  await expect
    .poll(() => s.host.textContent)
    .toContain("Could not read this brain's enforcing policy");
  s.failPolicy(0);
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.host.textContent).toContain(`Enforcing version: ${"b".repeat(64)}`);
});

test("T22 last_valid warning never claims current enforcement while refreshing or unavailable", async (ctx) => {
  const oldHash = "a".repeat(64),
    newHash = "b".repeat(64);
  const s = await scene(ctx, 320, "dark", [], {
    source: "last_valid",
    hash: oldHash,
    errors: ["invalid rule"],
  });
  await expect
    .poll(() => s.host.textContent)
    .toContain(
      `The policy file does not validate: invalid rule. Enforcing the last valid version ${oldHash}.`,
    );
  expect(s.host.textContent).toContain(`Enforcing version: ${oldHash}`);

  s.holdPolicy();
  s.setPolicy({ source: "last_valid", hash: newHash, errors: ["still invalid"] });
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(2);
  expect(s.host.textContent).toContain(`Last read version: ${oldHash}`);
  expect(s.host.textContent).toContain("Refreshing enforcing policy…");
  expect(s.host.textContent).not.toContain("Enforcing the last valid version");
  expect(s.host.textContent).not.toContain("The policy file does not validate:");
  expect(s.host.textContent).toContain(
    `Last read policy file did not validate: invalid rule. Last read valid version ${oldHash}; current enforcement is refreshing.`,
  );

  s.failPolicy(503);
  s.releasePolicy();
  await expect
    .poll(() => s.host.textContent)
    .toContain("Could not read this brain's enforcing policy");
  expect(s.host.textContent).not.toContain("Enforcing the last valid version");
  expect(s.host.textContent).not.toContain(oldHash);

  s.failPolicy(0);
  s.holdPolicy();
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(3);
  expect(s.host.textContent).not.toContain("Enforcing the last valid version");
  expect(s.host.textContent).toContain(
    `Last read policy file did not validate: invalid rule. Last read valid version ${oldHash}; current enforcement is refreshing.`,
  );

  s.releasePolicy();
  await expect
    .poll(() => s.host.textContent)
    .toContain(
      `The policy file does not validate: still invalid. Enforcing the last valid version ${newHash}.`,
    );
  expect(s.host.textContent).toContain(`Enforcing version: ${newHash}`);

  s.holdPolicy();
  s.setRead({ policyHash: newHash });
  s.setPolicy(null);
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(4);
  expect(s.host.textContent).not.toContain("Enforcing the last valid version");
  expect(s.host.textContent).toContain(
    `Last read policy file did not validate: still invalid. Last read valid version ${newHash}; current enforcement is refreshing.`,
  );

  s.releasePolicy();
  await expect.poll(() => s.host.textContent).toContain(`Enforcing version: ${newHash}`);
  expect(s.host.textContent).not.toContain("Enforcing the last valid version");
  expect(s.host.textContent).not.toContain("Last read policy file did not validate");
  expect(s.host.textContent).not.toContain("The policy file does not validate");
});

test("T22 invalid policy with default fallback never claims defaults apply while refreshing", async (ctx) => {
  const s = await scene(ctx, 320, "dark", [], {
    source: "default",
    hash: null,
    errors: ["bad schema"],
  });
  await expect
    .poll(() => s.host.textContent)
    .toContain(
      "The policy file does not validate: bad schema. No valid policy has been loaded; built-in defaults apply.",
    );

  s.holdPolicy();
  s.setRead({ policyHash: "b".repeat(64) });
  s.setPolicy(null);
  window.dispatchEvent(new Event("focus"));
  await expect.poll(() => s.calls.filter((c) => c.path.endsWith("/agent-policy")).length).toBe(2);
  expect(s.host.textContent).not.toContain("built-in defaults apply");
  expect(s.host.textContent).not.toContain("The policy file does not validate:");
  expect(s.host.textContent).toContain(
    "Last read policy file did not validate: bad schema. No valid policy was loaded on the last read; current enforcement is refreshing.",
  );

  s.releasePolicy();
  await expect.poll(() => s.host.textContent).toContain(`Enforcing version: ${"b".repeat(64)}`);
  expect(s.host.textContent).not.toContain("Last read policy file did not validate");
});

for (const phase of ["preparing", "committing"] as const)
  test(`T14 unavailable read fences a pending ${phase} reply`, async (ctx) => {
    const s = await scene(ctx, 320, "light");
    await button("Add origin").click();
    await page.getByLabelText("Origin", { exact: true }).fill("https://example.org");
    if (phase === "preparing") s.holdPrepare();
    await button("Review change").click();
    if (phase === "committing") {
      await expect.element(button("Save rule")).toBeVisible();
      s.holdCommit();
      await button("Save rule").click();
    }
    s.failList(503);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.textContent).toContain("Trust settings unavailable.");
    if (phase === "preparing") s.releasePrepare();
    else s.releaseCommit();
    s.failList(0);
    window.dispatchEvent(new Event("focus"));
    await expect.poll(() => s.host.textContent).not.toContain("Trust settings unavailable.");
    if (phase === "preparing") {
      await expect.element(button("Review change")).toBeEnabled();
      await expect.element(button("Save rule")).not.toBeInTheDocument();
    } else {
      await button("Check save receipt").click();
      await expect.element(button("Add origin")).toBeEnabled();
      expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
    }
  });

for (const pending of ["commit", "receipt"] as const)
  test(`T23 leave a pending ${pending} as unknown and fence its late reply`, async (ctx) => {
    const s = await prepared(ctx);
    if (pending === "commit") {
      s.holdCommit();
      await button("Save rule").click();
    } else {
      s.loseBeforeCommit();
      await button("Save rule").click();
      await expect.element(button("Check save receipt")).toBeVisible();
      s.holdReceipt();
      await button("Check save receipt").click();
    }
    await button("Leave as outcome unknown").click();
    if (pending === "commit") s.releaseCommit();
    else s.releaseReceipt();
    await expect.element(button("Add origin")).toBeEnabled();
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    expect(s.host.textContent).toContain("outcome remains unknown");
    expect(s.host.textContent).not.toContain("Publication proved");
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(1);
  });

test("T21 a responsive remount restores focus to the retained draft field", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  await button("Add origin").click();
  await page.getByLabelText("Label", { exact: true }).fill("Preserved harbor");
  (page.getByLabelText("Label", { exact: true }).element() as HTMLElement).focus();
  s.draw(null);
  s.draw(<TrustSettingsSection active />);
  await expect.element(button("Review change")).toBeEnabled();
  expect(document.activeElement).toBe(page.getByLabelText("Label", { exact: true }).element());
});

test("T21 a retained draft does not steal deliberately moved destination focus", async (ctx) => {
  const s = await scene(ctx, 320, "dark");
  await button("Add origin").click();
  await page.getByLabelText("Label", { exact: true }).fill("Preserved harbor");
  const destination = document.createElement("button");
  destination.textContent = "Another destination";
  document.body.append(destination);
  ctx.onTestFinished(() => destination.remove());
  destination.focus();
  s.draw(null);
  s.draw(<TrustSettingsSection active />);
  await expect.element(button("Review change")).toBeEnabled();
  expect(document.activeElement).toBe(destination);
});

test("T12 replacing the brain root exposes no prior-root facts even before passive effects", async (ctx) => {
  const s = await scene(ctx, 320, "light", [rule]);
  await button("Edit https://example.org:443").click();
  const other = createBrainUiRoot({
    storage: null,
    request: async (url) =>
      String(url).endsWith("/agent-policy")
        ? Response.json({
            source: "default",
            hash: null,
            path: "context/policies/governance.md",
            errors: [],
            warnings: [],
            profiles: { interactive: "governed", voice: "strict" },
            protectedPaths: [],
            workerLimits: null,
          })
        : Response.json({
            revision: "0",
            policyHash: null,
            error: null,
            rules: [],
            origins: [],
            repositories: [],
            instances: {},
            mutationAllowed: true,
            capabilities: {
              originRules: true,
              recipientRules: true,
              repositoryRules: false,
              repositoryIdentity: false,
              readOnlyReason: null,
            },
          }),
  });
  ctx.onTestFinished(() => other.dispose());
  const commits: string[] = [];
  function Audit({ children }: { children: ReactNode }) {
    useLayoutEffect(() => {
      commits.push(s.host.textContent ?? "");
    });
    return children;
  }
  s.draw(
    <BrainUiProvider root={s.ui}>
      <Audit>
        <TrustSettingsSection active />
      </Audit>
    </BrainUiProvider>,
  );
  await expect.poll(() => s.host.textContent).toContain("Trust revision 0");
  commits.length = 0;
  s.draw(
    <BrainUiProvider root={other}>
      <Audit>
        <TrustSettingsSection active />
      </Audit>
    </BrainUiProvider>,
  );
  await expect.element(button("Add origin")).toBeEnabled();
  expect(commits.length).toBeGreaterThan(0);
  expect(commits.every((text) => !text.includes("example.org"))).toBe(true);
});

for (const theme of ["dark", "light"])
  test(`trust facts in the composed Security pane fit the document at 320 ${theme}`, async (ctx) => {
    const s = await scene(ctx, 320, theme);
    s.host.style.display = "flex";
    s.host.style.flexDirection = "column";
    s.setRead({ policyHash: "a".repeat(64) });
    s.draw(
      <div style={{ maxWidth: 720, marginInline: "auto", padding: 12 }}>
        <PasskeyList
          credentials={[]}
          status="ready"
          busy={false}
          error={null}
          supported={false}
          hostname="example.org"
          onAdd={() => {}}
          onRename={() => {}}
          onDelete={() => {}}
          onSignOut={() => {}}
          sections={<TrustSettingsSection active />}
        />
      </div>,
    );
    await expect.element(button("Add origin")).toBeVisible();
    await expect
      .poll(() => s.host.querySelector("[data-agent-policy]")?.textContent)
      .toContain(`Enforcing version: ${"a".repeat(64)}`);
    expect(
      document.documentElement.scrollWidth,
      "Security composition fits the document",
    ).toBeLessThanOrEqual(innerWidth);
  });

for (const missing of ["capabilities", "originRules"] as const)
  test(`partial host response without ${missing} keeps Security readable and unsupported writes disabled`, async (ctx) => {
    const s = await scene(ctx, 320, "dark", [rule]);
    // Deliberate wire-level omission, including an otherwise asserted owner flag.
    s.setRead({
      capabilities: (missing === "capabilities"
        ? undefined
        : {
            recipientRules: true,
            repositoryRules: false,
            repositoryIdentity: false,
            readOnlyReason: null,
          }) as TrustSettingsRead["capabilities"],
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add origin")).toBeDisabled();
    await expect
      .element(
        page.getByText(
          "Origin enforcement unavailable. Configured origins are not confirmed active.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect.element(button("Remove https://example.org:443")).toBeEnabled();
    expect(
      s.calls.filter((c) => c.path.endsWith("/prepare") || c.path.endsWith("/commit")),
    ).toHaveLength(0);
  });

const validBaseRead = {
  revision: "1",
  policyHash: "a".repeat(64),
  error: null,
  rules: [rule],
  origins: [rule],
  repositories: [],
  instances: { [rule.id]: "birth-1" },
  mutationAllowed: true,
  capabilities: {
    originRules: true,
    recipientRules: true,
    repositoryRules: false,
    repositoryIdentity: true,
    readOnlyReason: null,
  },
} satisfies TrustSettingsRead;

for (const [label, malformed] of [
  ["missing origins", { ...validBaseRead, origins: undefined }],
  ["non-array repositories", { ...validBaseRead, repositories: {} }],
  ["non-array rules", { ...validBaseRead, rules: "not-an-array" }],
  [
    "malformed rule element",
    {
      ...validBaseRead,
      rules: [
        {
          id: "broken",
          label: "Broken",
          incomingContent: true,
          recipientWhileRestricted: false,
          selector: { kind: "web_origin", origin: "not-a-valid-origin" },
        },
      ],
      origins: [
        {
          id: "broken",
          label: "Broken",
          incomingContent: true,
          recipientWhileRestricted: false,
          selector: { kind: "web_origin", origin: "not-a-valid-origin" },
        },
      ],
    },
  ],
  [
    "rule omitting boolean flags",
    {
      ...validBaseRead,
      rules: [{ id: "ithaca", label: "Ithaca", selector: rule.selector }],
      origins: [{ id: "ithaca", label: "Ithaca", selector: rule.selector }],
    },
  ],
  [
    "inconsistent list partition",
    {
      ...validBaseRead,
      rules: [rule],
      origins: [],
      repositories: [],
    },
  ],
] as const)
  test(`malformed trust-settings read (${label}) degrades to unavailable, fences writes and recovers`, async (ctx) => {
    const s = await prepared(ctx);
    expect(s.host.querySelector("pre")).not.toBeNull();
    s.setRawRead(malformed);
    window.dispatchEvent(new Event("focus"));
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("Trust settings unavailable. No configured rule is confirmed active.");
    await expect.element(page.getByText("No trust policy loaded.", { exact: true })).toBeVisible();
    expect(s.host.textContent).not.toContain("No rules configured.");
    expect(s.host.querySelector("pre")).toBeNull();
    await expect.element(button("Save rule")).toBeDisabled();
    expect(s.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(0);

    // Recovers cleanly to a valid empty policy (distinct from malformed) and to a valid populated read.
    s.setRead({ revision: "0", policyHash: null, rules: [], instances: {} });
    window.dispatchEvent(new Event("focus"));
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect
      .element(
        page
          .getByText("No rules configured. No sources gain trust from this list.", { exact: true })
          .first(),
      )
      .toBeVisible();
    await expect.element(button("Save rule")).toBeEnabled();

    await button("Cancel").click();
    s.setRead({ revision: "2", policyHash: "b".repeat(64), rules: [rule] });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Edit https://example.org:443")).toBeEnabled();
  });

test("composed Settings stays mounted on malformed trust-settings reads and recovers on valid read", async (ctx) => {
  const s = await scene(ctx, 1280, "dark", [rule]);
  let trustPayload: unknown = { ...validBaseRead, origins: undefined };
  const composed = createBrainUiRoot({
    storage: null,
    request: async (url) => {
      const path = new URL(String(url), location.href).pathname;
      if (path.endsWith("/trust-settings")) return Response.json(trustPayload);
      if (path.endsWith("/agent-policy"))
        return Response.json({ error: "Not configured" }, { status: 404 });
      if (path.endsWith("/passkey/list")) return Response.json({ credentials: [] });
      if (path.endsWith("/tool-permissions")) return Response.json({ tools: [] });
      return Response.json({
        models: [],
        customModels: [],
        discovery: { enabled: false },
        providers: [],
        tools: [],
        principals: [],
        credentials: [],
        skills: [],
        enabled: [],
        available: [],
      });
    },
  });
  ctx.onTestFinished(() => composed.dispose());
  composed.stores.ui.getState().openSettings("security");
  s.draw(
    <BrainUiProvider root={composed}>
      <SettingsPanel open onClose={() => {}} />
    </BrainUiProvider>,
  );
  await import("../../src/components/settings/passkey-tab.js");
  await expect
    .element(page.getByRole("heading", { name: "Source trust and data sending", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Trust settings unavailable. No configured rule is confirmed active.");
  await expect.element(page.getByText("No trust policy loaded.", { exact: true })).toBeVisible();
  expect(page.getByRole("tabpanel").element().textContent).not.toContain("No rules configured.");
  // Settings frame and sibling Security controls remain mounted and intact.
  await expect.element(page.getByRole("tab", { name: "Security", exact: true })).toBeVisible();
  await expect.element(page.getByRole("tab", { name: "Models", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Sign out everywhere", exact: true }))
    .toBeVisible();

  // Recovery from a prior malformed read restores normal trust rendering inside Settings.
  trustPayload = validBaseRead;
  window.dispatchEvent(new Event("focus"));
  await expect.element(button("Edit https://example.org:443")).toBeEnabled();
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
});

for (const nonBoolean of ["false", 1] as const)
  test(`truthy non-boolean capability (${JSON.stringify(nonBoolean)}) keeps enforcement-dependent actions disabled`, async (ctx) => {
    const repoRule: TrustRule = {
      id: "navigation",
      label: "Navigation",
      incomingContent: true,
      recipientWhileRestricted: false,
      selector: {
        kind: "github_repository",
        host: "github.com",
        owner: "odysseus",
        repository: "navigation",
        repositoryId: "12",
      },
    };
    const s = await scene(ctx, 320, "light", [rule, repoRule]);
    s.setRawRead({
      ...validBaseRead,
      rules: [rule, repoRule],
      origins: [rule],
      repositories: [repoRule],
      instances: { [rule.id]: "birth-1", [repoRule.id]: "birth-1" },
      capabilities: {
        originRules: nonBoolean,
        recipientRules: nonBoolean,
        repositoryRules: nonBoolean,
        repositoryIdentity: nonBoolean,
        readOnlyReason: null,
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add origin")).toBeDisabled();
    await expect.element(button("Add repository or organization")).toBeDisabled();
    await expect
      .element(button("Edit github.com/odysseus/navigation · repository ID 12"))
      .toBeDisabled();
    await expect
      .element(
        page.getByText(
          "Origin enforcement unavailable. Configured origins are not confirmed active.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect
      .element(
        page.getByText(
          "Recipient enforcement unavailable; configured permission is not confirmed active.",
          { exact: true },
        ),
      )
      .toBeVisible();
    await expect.element(page.getByText(/Repository enforcement unavailable\./)).toBeVisible();
    await expect.element(button("Remove https://example.org:443")).toBeEnabled();

    // Isolate repositoryRules with repositoryIdentity strictly true so truthy non-true repositoryRules
    // still shows the unavailability notice and disables repository writes.
    s.setRawRead({
      ...validBaseRead,
      rules: [rule, repoRule],
      origins: [rule],
      repositories: [repoRule],
      instances: { [rule.id]: "birth-1", [repoRule.id]: "birth-1" },
      capabilities: {
        originRules: true,
        recipientRules: true,
        repositoryRules: nonBoolean,
        repositoryIdentity: true,
        readOnlyReason: null,
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add origin")).toBeEnabled();
    await expect.element(page.getByText(/Repository enforcement unavailable\./)).toBeVisible();
    await expect.element(button("Add repository or organization")).toBeDisabled();
    await expect
      .element(button("Edit github.com/odysseus/navigation · repository ID 12"))
      .toBeDisabled();

    // Even when originRules and repositoryRules are strictly true, truthy non-true recipientRules
    // keeps the recipient checkbox disabled and truthy non-true repositoryIdentity keeps repository writes disabled.
    s.setRawRead({
      ...validBaseRead,
      rules: [rule, repoRule],
      origins: [rule],
      repositories: [repoRule],
      instances: { [rule.id]: "birth-1", [repoRule.id]: "birth-1" },
      capabilities: {
        originRules: true,
        recipientRules: nonBoolean,
        repositoryRules: true,
        repositoryIdentity: nonBoolean,
        readOnlyReason: null,
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add origin")).toBeEnabled();
    await expect
      .element(page.getByText(/Repository enforcement unavailable\./))
      .not.toBeInTheDocument();
    await expect.element(button("Add repository or organization")).toBeDisabled();
    await expect
      .element(button("Edit github.com/odysseus/navigation · repository ID 12"))
      .toBeDisabled();
    await button("Add origin").click();
    await expect
      .element(page.getByRole("checkbox", { name: /Allow sending data while restricted/ }))
      .toBeDisabled();
    await button("Cancel").click();

    // Even when all capabilities are strictly true, truthy non-true mutationAllowed keeps writes disabled.
    s.setRawRead({
      ...validBaseRead,
      rules: [rule, repoRule],
      origins: [rule],
      repositories: [repoRule],
      instances: { [rule.id]: "birth-1", [repoRule.id]: "birth-1" },
      mutationAllowed: nonBoolean,
      capabilities: {
        originRules: true,
        recipientRules: true,
        repositoryRules: true,
        repositoryIdentity: true,
        readOnlyReason: null,
      },
    });
    window.dispatchEvent(new Event("focus"));
    await expect.element(button("Add origin")).toBeDisabled();
    await expect.element(button("Add repository or organization")).toBeDisabled();
    await expect.element(button("Remove https://example.org:443")).toBeDisabled();
    expect(
      s.calls.filter((c) => c.path.endsWith("/prepare") || c.path.endsWith("/commit")),
    ).toHaveLength(0);
  });
