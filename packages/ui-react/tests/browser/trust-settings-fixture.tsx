import { expect, type TestContext } from "vitest";
import { page } from "vitest/browser";
import type { AgentPolicyRead } from "@schlessera/brain-ui-sdk/protocol";
import { TrustSettingsSection } from "../../src/components/settings/trust-settings-section.js";
import type {
  TrustChange,
  TrustOperation,
  TrustRule,
  TrustSettingsRead,
} from "../../src/lib/trust-settings.js";
import { mount } from "./hit-reach-scene.js";

export const button = (name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

export const rule = {
  id: "ithaca",
  label: "Ithaca",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: { kind: "web_origin", scheme: "https", host: "example.org", port: 443 },
} satisfies TrustRule;

export async function trustScene(
  ctx: TestContext,
  width: number,
  theme: string,
  rules: TrustRule[] = [],
  options: { checkPointerPremise?: boolean; policy?: Partial<AgentPolicyRead> } = {},
) {
  let read: TrustSettingsRead = {
    revision: "0",
    policyHash: null,
    error: null,
    instances: Object.fromEntries(rules.map((r) => [r.id, "birth-0"])),
    rules,
    origins: rules.filter((r) => !r.selector.kind.startsWith("github_")),
    repositories: rules.filter((r) => r.selector.kind.startsWith("github_")),
    mutationAllowed: true,
    capabilities: {
      originRules: true,
      recipientRules: true,
      repositoryRules: false,
      repositoryIdentity: true,
      readOnlyReason: null,
    },
  };
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let change: TrustChange,
    operation: TrustOperation,
    stale = false,
    loseReply = false;
  let listFailure = 0,
    policyFailure = 0,
    receiptFailure = 0,
    commitFailure = 0,
    expired = false,
    prepareExpired = false,
    dropCommit = false;
  let prepareWait: Promise<void> | undefined, listWait: Promise<void> | undefined;
  let releaseList: (() => void) | undefined;
  let commitWait: Promise<void> | undefined,
    policyWait: Promise<void> | undefined,
    receiptWait: Promise<void> | undefined;
  let releaseReceipt: (() => void) | undefined;
  let releaseCommit: (() => void) | undefined, releasePolicy: (() => void) | undefined;
  let prepareReplies = 0,
    commitEnforced = true;
  let releasePrepare: (() => void) | undefined;
  let policyOverride: Partial<AgentPolicyRead> | null = options.policy ?? null;
  let rawRead: { value: unknown } | null = null;
  const s = await mount(
    ctx,
    width,
    async (url, init) => {
      const path = new URL(url, location.href).pathname,
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      if (path.endsWith("/agent-policy")) {
        const hash = read.policyHash;
        const override = policyOverride;
        if (policyWait) await policyWait;
        return policyFailure
          ? Response.json({ reason: "unavailable" }, { status: policyFailure })
          : Response.json({
              source: hash ? "policy" : "default",
              hash,
              path: "context/policies/governance.md",
              errors: [],
              warnings: [],
              profiles: { interactive: "governed", voice: "strict" },
              protectedPaths: [],
              workerLimits: null,
              ...override,
            });
      }
      if (path.endsWith("/trust-settings/prepare")) {
        if (stale) return Response.json({ error: "stale_base" }, { status: 409 });
        change = body.change;
        operation = {
          receipt: {
            requestId: "ithaca-review",
            stage: "prepared",
            publication: "not_published",
            currentRule: "unknown",
            enforcement: "unavailable",
            reason: null,
          },
          review: {
            reviewId: "ithaca-bytes",
            reviewedBytesHash: "a".repeat(64),
            base: null,
            proposed: JSON.stringify(change),
            diff: JSON.stringify(change),
            expiresAt: Date.now() + 60_000,
            expired: prepareExpired,
            includesFutureRepositories: false,
          },
          policy: read,
          capabilities: read.capabilities,
        };
        if (prepareWait) await prepareWait;
        prepareReplies++;
        return Response.json(operation);
      }
      if (path.endsWith("/trust-settings/commit")) {
        if (commitFailure)
          return Response.json({ reason: "unauthorized" }, { status: commitFailure });
        if (dropCommit) throw new Error("connection ended before commit");
        if (expired) return Response.json({ reason: "request_expired" }, { status: 409 });
        const selected = change;
        read.rules =
          selected.action === "remove"
            ? read.rules.filter((r) => r.id !== selected.ruleId)
            : [...read.rules.filter((r) => r.id !== selected.rule.id), selected.rule];
        read = {
          ...read,
          revision: String(Number(read.revision) + 1),
          policyHash: "a".repeat(64),
          origins: read.rules.filter((r) => !r.selector.kind.startsWith("github_")),
          repositories: read.rules.filter((r) => r.selector.kind.startsWith("github_")),
        };
        operation = {
          ...operation,
          receipt: {
            ...operation.receipt,
            stage: commitEnforced ? "committed" : "partial",
            publication: "proved",
            currentRule: change.action === "remove" ? "removed" : "present",
            enforcement: commitEnforced ? "enforced" : "unavailable",
          },
        };
        if (commitWait) await commitWait;
        if (loseReply) throw new Error("lost reply");
        return Response.json(operation);
      }
      if (path.endsWith("/trust-settings/ithaca-review")) {
        if (receiptWait) await receiptWait;
        return receiptFailure
          ? Response.json({ reason: "unavailable" }, { status: receiptFailure })
          : Response.json(operation);
      }
      if (listWait) await listWait;
      return listFailure
        ? Response.json({ reason: "read_unavailable" }, { status: listFailure })
        : Response.json(rawRead ? rawRead.value : read);
    },
    options,
  );
  s.ui.stores.connection.getState().setVpnStatus("connected", "odysseus");
  document.documentElement.dataset.theme = theme;
  s.draw(<TrustSettingsSection active />);
  await expect.element(button("Add origin")).toBeVisible();
  return {
    ...s,
    calls,
    setRead(next: Partial<TrustSettingsRead>) {
      rawRead = null;
      read = {
        ...read,
        ...next,
        ...(next.rules
          ? {
              origins: next.rules.filter((r) => !r.selector.kind.startsWith("github_")),
              repositories: next.rules.filter((r) => r.selector.kind.startsWith("github_")),
            }
          : {}),
      };
    },
    setRawRead(value: unknown) {
      rawRead = { value };
    },
    clearRawRead() {
      rawRead = null;
    },
    holdReceipt() {
      receiptWait = new Promise<void>((resolve) => {
        releaseReceipt = resolve;
      });
    },
    releaseReceipt() {
      releaseReceipt?.();
    },
    holdCommit() {
      commitWait = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
    },
    releaseCommit() {
      releaseCommit?.();
    },
    holdPolicy() {
      policyWait = new Promise<void>((resolve) => {
        releasePolicy = resolve;
      });
    },
    releasePolicy() {
      releasePolicy?.();
    },
    failPolicy(status: number) {
      policyFailure = status;
    },
    setPolicy(next: Partial<AgentPolicyRead> | null) {
      policyOverride = next;
    },
    unavailableCommit() {
      commitEnforced = false;
    },
    prepareReplies() {
      return prepareReplies;
    },
    failReceipt(status: number) {
      receiptFailure = status;
    },
    rejectCommit(status: number) {
      commitFailure = status;
    },
    loseBeforeCommit() {
      dropCommit = true;
    },
    holdList() {
      listWait = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
    },
    releaseList() {
      releaseList?.();
    },
    failList(status: number) {
      listFailure = status;
    },
    expireHostReview() {
      expired = true;
      operation.review.expiresAt = Date.now() - 1;
      operation.review.expired = true;
    },
    prepareHostExpired() {
      prepareExpired = true;
    },
    omitReviewExpired() {
      delete operation.review.expired;
    },
    proveCommitOnHost() {
      const selected = change;
      read.rules =
        selected.action === "remove"
          ? read.rules.filter((r) => r.id !== selected.ruleId)
          : [...read.rules.filter((r) => r.id !== selected.rule.id), selected.rule];
      read = {
        ...read,
        revision: String(Number(read.revision) + 1),
        policyHash: "a".repeat(64),
        origins: read.rules.filter((r) => !r.selector.kind.startsWith("github_")),
        repositories: read.rules.filter((r) => r.selector.kind.startsWith("github_")),
      };
      operation = {
        ...operation,
        receipt: {
          ...operation.receipt,
          stage: commitEnforced ? "committed" : "partial",
          publication: "proved",
          currentRule: selected.action === "remove" ? "removed" : "present",
          enforcement: commitEnforced ? "enforced" : "unavailable",
        },
      };
    },
    unknownExpiredReceipt() {
      operation.receipt.stage = "unknown";
      operation.receipt.publication = "unknown";
      operation.review.expiresAt = Date.now() - 1;
      operation.review.expired = true;
    },
    holdPrepare() {
      prepareWait = new Promise<void>((resolve) => {
        releasePrepare = resolve;
      });
    },
    releasePrepare() {
      releasePrepare?.();
    },
    stale(value: boolean) {
      stale = value;
    },
    loseReply() {
      loseReply = true;
    },
  };
}
