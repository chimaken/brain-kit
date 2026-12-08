import { trustPolicyGeneration } from "./trust-policy-generation.js";
import type { ReferenceOwnerPolicy, ReferenceOwnerRoot } from "./reference-owner-resolution.js";
/** Human Settings operations. Markdown is authoritative; these rows are bounded
 * request/audit receipts, never a second policy source or an agent turn. */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync, rmdirSync } from "node:fs";
import { resolve, join } from "node:path";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import {
  openGovernancePolicyAnchored,
  verifyGovernancePolicyAnchored,
  parseGovernancePolicy,
  TrustedSourcesSchema,
  TrustRuleSchema,
  TRUST_RUNTIME_CAPABILITIES,
  GovernancePolicyReadError,
  type TrustRule,
  type AnchoredGovernancePolicy,
} from "@schlessera/brain-common/internal/governance-policy";
import { BRAIN_LOCK_KEY, type KeyedLock } from "@schlessera/brain-ui-sdk/server";
import { procedureCaller, readSnapshot, type SqliteWriter } from "../db/write-worker.js";
import { publishProtectedPolicy } from "./policy-publication.js";
import * as writes from "./trust-settings-writes.js";
import type { createTrustGitHubIdentity, TrustGitHubIdentity } from "./trust-github-identity.js";
import { ReferenceTransportError } from "./reference-transport.js";
import { resolvePrincipal, isUsablePrincipal } from "../db/principals.js";
const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const id = () => randomBytes(24).toString("base64url");
const exactDiff = (before: string | null, after: string) =>
  (before ?? "")
    .split("\n")
    .map((line) => `- ${line}`)
    .concat(after.split("\n").map((line) => `+ ${line}`))
    .join("\n");
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const MAX_TRUST_REVISION = 18446744073709551615n;
const revision = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/u)
  .refine(
    (value) => /^(0|[1-9][0-9]{0,19})$/u.test(value) && BigInt(value) <= MAX_TRUST_REVISION,
    "Revision exhausted",
  );
const ruleId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const TrustPrepareSchema = z.strictObject({
  version: z.literal(1),
  expectedTrustRevision: revision,
  expectedPolicyHash: digest.nullable(),
  change: z.discriminatedUnion("action", [
    z.strictObject({ action: z.literal("create"), rule: TrustRuleSchema }),
    z.strictObject({ action: z.literal("edit"), rule: TrustRuleSchema }),
    z.strictObject({ action: z.literal("remove"), ruleId }),
  ]),
});
const TrustCommitSchema = z.strictObject({
  version: z.literal(1),
  requestId: ruleId,
  reviewId: ruleId,
  reviewedBytesHash: digest,
});
type Prepare = z.output<typeof TrustPrepareSchema>;
/** Serializes every durable trust projection write apart from `BRAIN_LOCK_KEY`,
 * so a changed-policy refresh never waits behind a running index (#4404).
 * Order: a holder of `BRAIN_LOCK_KEY` may take this key; a holder of this key
 * never waits for `BRAIN_LOCK_KEY`. */
export const TRUST_PROJECTION_LOCK_KEY = "trust-projection";
/** Bounds a background recovery's projection lock wait; a failed attempt
 * retries on a later stale read after the retry delay (#4352). */
const TRUST_RECOVERY_WAIT_MS = 10_000,
  TRUST_RECOVERY_RETRY_MS = 1_000;
/** While a turn subscribes, the policy metadata generation is checked this often. */
const TRUST_WATCH_MS = 1_000;
type Commit = z.output<typeof TrustCommitSchema>;
export class TrustSettingsError extends Error {
  constructor(
    readonly code: string,
    readonly status: 400 | 403 | 404 | 409 | 503 = 409,
  ) {
    super(code);
  }
}
interface Projection {
  revision: string;
  rules: TrustRule[];
  policyHash: string | null;
  error: string | null;
}
type LiveProjection = Projection & { readonly ruleInstances: Readonly<Record<string, string>> };
/** Kept off every strict Settings JSON response; captured atomically with its projection. */
const withInstances = (
  projection: Projection,
  instances: Readonly<Record<string, string>>,
): LiveProjection =>
  Object.defineProperty(projection, "ruleInstances", {
    value: Object.freeze(instances),
    enumerable: false,
  }) as LiveProjection;
export interface Receipt {
  version: 1;
  requestId: string;
  operationId: string;
  stage: "prepared" | "file_published" | "committed" | "partial" | "unknown" | "refused";
  publication: "not_published" | "proved" | "unknown";
  ruleId: string;
  publishedTrustRevision: string | null;
  currentRule: "present" | "removed" | "changed" | "unknown";
  enforcement: "unavailable" | "enforced";
  reason: string | null;
}
interface Payload {
  input: Prepare;
  reviewId: string;
  proposed: string;
  proposedHash: string;
  base: string | null;
  topology: string;
  rule: TrustRule | null;
  githubIdentity?: TrustGitHubIdentity;
  safetyReview?: {
    body: import("@schlessera/brain-ui-sdk/protocol").SafetyReviewBody;
    requestId: string;
  };
}
interface Row {
  principal_id: string;
  brain_id: string;
  authority: string;
  expires_at: number;
  retain_until: number;
  payload: string;
  stage: string;
  proof: string | null;
  receipt: string;
}
const topology = (root: string) =>
  [
    root,
    join(root, "context"),
    join(root, "context/policies"),
    join(root, "context/policies/governance.md"),
  ].map((path, i) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (i < 3 && !stat.isDirectory()) throw new TrustSettingsError("stale_base");
    return i < 3 ? [stat.dev, stat.ino] : [stat.dev, stat.ino, stat.ctimeMs];
  });
const matchesTopology = (root: string, expected: string, created: boolean) => {
  const a = JSON.parse(expected) as unknown[],
    b = topology(root);
  return a.every(
    (entry, i) =>
      (created && i < 3 && entry === null) || JSON.stringify(entry) === JSON.stringify(b[i]),
  );
};
/** Only the taint block changes. Parse-back equality refuses aliases, merge keys
 * or exotic layouts that would alter any unrelated setting. Review shows exact bytes. */
function edit(text: string | null, rules: TrustRule[]): string {
  const before = text ?? "---\nschema_version: 1\n---\n";
  const m = /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?\r?\n)?((?:---|\.\.\.)[ \t]*(?:\r?\n|$))/u.exec(
    before,
  );
  if (!m) throw new TrustSettingsError("unsupported_layout");
  const data = parseFrontmatter(before, { dataOnly: true }).data;
  const taint = { ...data.taint, trusted_sources: rules };
  const lines = (m[2] ?? "").split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const start = lines.findIndex((line) => /^taint[ \t]*:/u.test(line));
  const block = `taint: ${JSON.stringify(taint)}`;
  if (start < 0) lines.push(block);
  else {
    let end = start + 1;
    while (end < lines.length && !/^[^\s#]/u.test(lines[end]!)) end++;
    while (end > start + 1 && /^\s*(?:#.*)?$/u.test(lines[end - 1]!)) end--;
    lines.splice(start, end - start, block);
  }
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  const after = m[1] + lines.join(newline) + newline + m[3] + before.slice(m[0].length);
  const expected = { ...data, taint };
  if (
    JSON.stringify(parseFrontmatter(after, { dataOnly: true }).data) !== JSON.stringify(expected) ||
    !parseGovernancePolicy(Buffer.from(after)).ok
  )
    throw new TrustSettingsError("unsupported_layout");
  return after;
}
export function createTrustSettings(options: {
  root: string;
  db: Database;
  writer?: SqliteWriter;
  lock: Pick<KeyedLock, "withLock">;
  /** Null unless the current password-mode human principal remains usable. The
   * fingerprint includes credential/lifetime identity, never a body/channel claim. */
  authority(principalId: string): string | null;
  observe(
    operationId: string,
    operation: (publish?: (write: () => void) => Promise<void>) => void | Promise<void>,
  ): Promise<void>;
  ownerRoot?: Readonly<ReferenceOwnerRoot>;
  /** The composed host has installed the origin admission and stream fences. */
  originEnforcement?: true;
  github?: ReturnType<typeof createTrustGitHubIdentity>;
  now?: () => number;
  /** Host-only: the background recovery's lock wait bound. */
  recoveryWaitMs?: number;
  /** Host-only deterministic crash/race injection, never wired from HTTP. */
  checkpoint?(stage: string): void | Promise<void>;
}) {
  let root: string;
  try {
    root = realpathSync(options.root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    root = resolve(options.root);
  }
  const brain = hash(root);
  const preparationAvailable = () => process.platform === "linux";
  const capabilities = {
    ...TRUST_RUNTIME_CAPABILITIES,
    repositoryIdentity: !!options.github,
    originRules: options.originEnforcement === true,
    recipientRules: options.originEnforcement === true,
    readOnlyReason: options.originEnforcement ? null : "Runtime trust enforcement is unavailable",
  };
  const call = procedureCaller(options.db, writes, undefined, options.writer),
    now = options.now ?? Date.now;
  const authority = (principal: string, expected?: string) => {
    const value = options.authority(principal);
    if (!value || (expected !== undefined && expected !== value))
      throw new TrustSettingsError("unauthorized", 403);
    return value;
  };
  const projection = (): LiveProjection => {
    const row = options.db
      .query("SELECT * FROM trust_settings_projection WHERE brain_id=?")
      .get(brain) as {
      revision: string;
      rules: string;
      policy_hash: string | null;
      error: string | null;
      rule_instances: string;
    } | null;
    return row
      ? withInstances(
          {
            revision: row.revision,
            rules: JSON.parse(row.rules),
            policyHash: row.policy_hash,
            error: row.error,
          },
          JSON.parse(row.rule_instances),
        )
      : withInstances({ revision: "0", rules: [], policyHash: null, error: null }, {});
  };
  const listeners = new Set<() => void>();
  type Observation =
    | { kind: "valid"; rules: TrustRule[]; policyHash: string | null }
    | { kind: "unavailable" };
  let observed: { generation: string; value: Observation } | undefined;
  let retained: LiveProjection | undefined, retainedFor: Observation | undefined;
  let liveCache:
    | { observation: Observation; base: LiveProjection; value: LiveProjection }
    | undefined;
  // Metadata is the per-chunk fence. Include every ancestry identity and the
  // file's nanosecond change identity, without reading policy bytes or SQLite.
  const generation = () => trustPolicyGeneration(root);
  /** One state machine for live reads and durable refresh. Changed verification
   * always fences; stable invalid/unreadable bytes retain last-valid evidence. */
  const observePolicy = (): Observation => {
    let before: string;
    try {
      before = generation();
    } catch {
      return { kind: "unavailable" };
    }
    if (observed?.generation === before) return observed.value;
    let target: AnchoredGovernancePolicy | undefined, value: Observation;
    try {
      target = openGovernancePolicyAnchored(root);
      const policyHash = target.bytes === null ? null : hash(target.bytes);
      verifyGovernancePolicyAnchored(target, policyHash);
      const checked = target.bytes === null ? null : parseGovernancePolicy(target.bytes);
      value =
        checked && !checked.ok
          ? { kind: "unavailable" }
          : { kind: "valid", rules: checked?.effective.taint.trusted_sources ?? [], policyHash };
    } catch (error) {
      if (
        error instanceof GovernancePolicyReadError &&
        ["changed", "mismatch", "ancestry"].includes(error.refusal)
      )
        throw new TrustSettingsError("stale_revision");
      value =
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? { kind: "valid", rules: [], policyHash: null }
          : { kind: "unavailable" };
    } finally {
      target?.close();
    }
    // Also catch replacement around an unreadable/invalid snapshot or after
    // the anchored verification. Never memoize a raced observation as stable.
    let after: string;
    try {
      after = generation();
    } catch {
      throw new TrustSettingsError("stale_revision");
    }
    if (after !== before) throw new TrustSettingsError("stale_revision");
    observed = { generation: after, value };
    return value;
  };
  // Fences are per reader: whichever reader writes the durable row, each one
  // notifies its own subscribers when the view it serves changes (#4352).
  let fenced: string | undefined,
    notifying = false;
  const flush = () => {
    if (!notifying) return;
    notifying = false;
    for (const listener of listeners) listener();
  };
  const fence = (value: LiveProjection) => {
    const key = JSON.stringify([value.revision, value.rules, value.ruleInstances]);
    // An unknown earlier view (a subscriber whose first read was fenced) notifies too.
    if (fenced !== key && listeners.size) {
      notifying = true;
      queueMicrotask(flush);
    }
    fenced = key;
  };
  /** Stable verified rules that differ from the durable projection: serve the
   * durable revision and hash restricted to rules the edit left byte-identical.
   * A source instance survives only where its selector and incomingContent are
   * unchanged, so a removed or retargeted source fails its own fence while
   * unrelated sources and relays continue. Added rules wait for the projection. */
  const restrictedViews = new WeakSet<LiveProjection>();
  const restrict = (base: LiveProjection, rules: readonly TrustRule[]): LiveProjection => {
    const verified = new Map(rules.map((rule) => [rule.id, rule]));
    const source = (rule: TrustRule | undefined) =>
      rule && JSON.stringify([rule.selector, rule.incomingContent]);
    const instances: Record<string, string> = {};
    for (const rule of base.rules)
      if (
        base.ruleInstances[rule.id] !== undefined &&
        source(verified.get(rule.id)) === source(rule)
      )
        instances[rule.id] = base.ruleInstances[rule.id]!;
    const value = withInstances(
      {
        ...base,
        rules: base.rules.filter(
          (rule) => JSON.stringify(verified.get(rule.id)) === JSON.stringify(rule),
        ),
        error: null,
      },
      instances,
    );
    restrictedViews.add(value);
    return value;
  };
  /** `strict` refuses a disagreement (durable refreshes and Settings); live
   * reads serve the restricted view and reconcile in the background. */
  const freshProjection = (strict = true): LiveProjection => {
    const observation = observePolicy();
    if (observation.kind === "unavailable") {
      const p = projection();
      return withInstances({ ...p, error: "policy_unavailable" }, p.ruleInstances);
    }
    // An unverified projection is never cached: another reader may be seeing
    // the published file while its writer is still committing the projection.
    const base = retained && retainedFor === observation ? retained : projection();
    if (
      liveCache?.observation === observation &&
      liveCache.base === base &&
      (!strict || !restrictedViews.has(liveCache.value))
    )
      return liveCache.value;
    let value: LiveProjection;
    if (
      observation.kind === "valid" &&
      JSON.stringify(observation.rules) !== JSON.stringify(base.rules)
    ) {
      if (strict) throw new TrustSettingsError("stale_revision");
      value = restrict(base, observation.rules);
    } else {
      retained = base;
      retainedFor = observation;
      value = withInstances(
        { ...base, policyHash: observation.policyHash, error: null },
        base.ruleInstances,
      );
    }
    fence(value);
    liveCache = { observation, base, value };
    return value;
  };
  // A stale live read (out-of-band edit or sync during an active turn) serves
  // the restricted view, or refuses while verification itself changed, and
  // schedules one bounded background reconciliation. A failed attempt retries
  // by timer; an active subscriber also watches the policy generation, so an
  // edit is fenced and reconciled without waiting for another admission.
  let recovering = false,
    recoveryAfter = 0,
    pending = false,
    closed = false;
  let retry: ReturnType<typeof setTimeout> | undefined,
    watch: ReturnType<typeof setInterval> | undefined;
  const recover = () => {
    pending = true;
    // A closed reader starts no projection write; its reads stay restricted.
    if (closed || recovering || now() < recoveryAfter) return;
    recovering = true;
    void options.lock
      .withLock(TRUST_PROJECTION_LOCK_KEY, project, {
        timeoutMs: options.recoveryWaitMs ?? TRUST_RECOVERY_WAIT_MS,
      })
      .then(
        () => {
          recoveryAfter = 0;
        },
        () => {
          recoveryAfter = now() + TRUST_RECOVERY_RETRY_MS;
          clearTimeout(retry);
          if (closed) return;
          retry = setTimeout(() => {
            retry = undefined;
            recoveryAfter = 0;
            if (pending)
              try {
                liveRead();
              } catch {
                /* Still fenced. */
              }
          }, TRUST_RECOVERY_RETRY_MS);
          retry.unref?.();
        },
      )
      .finally(() => {
        recovering = false;
      });
  };
  const liveRead = (): LiveProjection => {
    let value: LiveProjection;
    try {
      value = freshProjection(false);
    } catch (error) {
      if (error instanceof TrustSettingsError && error.code === "stale_revision") recover();
      throw error;
    }
    if (restrictedViews.has(value)) recover();
    else pending = false;
    return value;
  };
  const watchPolicy = () => {
    if (closed || watch || !listeners.size) return;
    watch = setInterval(() => {
      if (!listeners.size) {
        clearInterval(watch);
        watch = undefined;
        return;
      }
      let current: string | undefined;
      try {
        current = generation();
      } catch {
        /* An unreadable root is read below. */
      }
      if (pending || current === undefined || current !== observed?.generation)
        try {
          liveRead();
        } catch {
          /* Still fenced. */
        }
    }, TRUST_WATCH_MS);
    watch.unref?.();
  };
  const live = {
    read: liveRead,
    revision: () => liveRead().revision,
    refresh: async (signal?: AbortSignal) => {
      signal?.throwIfAborted();
      try {
        const value = observePolicy(),
          row = projection();
        // A missing row's synthetic empty projection is not durable proof.
        const exists =
          options.db
            .query("SELECT 1 FROM trust_settings_projection WHERE brain_id=?")
            .get(brain) !== null;
        if (
          value.kind === "valid" &&
          exists &&
          row.error === null &&
          row.policyHash === value.policyHash
        )
          return freshProjection();
      } catch (error) {
        if (!(error instanceof TrustSettingsError) || error.code !== "stale_revision") throw error;
      }
      return refresh(signal);
    },
    subscribe(changed: () => void) {
      listeners.add(changed);
      try {
        fence(freshProjection(false));
      } catch {
        /* The first fenced read sets it. */
      }
      watchPolicy();
      return () => {
        listeners.delete(changed);
        if (!listeners.size) {
          clearInterval(watch);
          watch = undefined;
        }
      };
    },
  };
  /** The durable projection write. Callers hold `TRUST_PROJECTION_LOCK_KEY`. */
  const project = async (): Promise<Projection> => {
    const old = projection(),
      value = observePolicy();
    if (value.kind === "unavailable") {
      const instances = await call(
        "projection",
        brain,
        old.revision,
        JSON.stringify(old.rules),
        old.policyHash,
        "policy_unavailable",
      );
      const next = withInstances({ ...old, error: "policy_unavailable" }, instances);
      retained = next;
      retainedFor = value;
      return freshProjection();
    }
    const { rules, policyHash } = value;
    const changed = JSON.stringify(old.rules) !== JSON.stringify(rules);
    if (changed && BigInt(old.revision) >= MAX_TRUST_REVISION)
      throw new TrustSettingsError("capacity", 503);
    const next = {
      revision: changed ? String(BigInt(old.revision) + 1n) : old.revision,
      rules,
      policyHash,
      error: null,
    };
    const instances = await call(
      "projection",
      brain,
      next.revision,
      JSON.stringify(rules),
      policyHash,
      null,
    );
    retained = withInstances(next, instances);
    retainedFor = value;
    // Publish this durable revision to this reader's fences before returning.
    const current = freshProjection();
    flush();
    return current;
  };
  const refresh = (signal?: AbortSignal): Promise<Projection> =>
    options.lock.withLock(
      TRUST_PROJECTION_LOCK_KEY,
      () => {
        signal?.throwIfAborted();
        return project();
      },
      signal ? { signal } : undefined,
    );
  const row = (principal: string, request: string): Row => {
    authority(principal);
    const r = options.db
      .query(
        "SELECT * FROM trust_settings_operations WHERE request_id=? AND brain_id=? AND principal_id=?",
      )
      .get(request, brain, principal) as Row | null;
    if (!r || r.retain_until < now()) throw new TrustSettingsError("unavailable", 404);
    authority(principal, r.authority);
    return r;
  };
  const current = (receipt: Receipt, payload: Payload, p: Projection): Receipt => {
    const rule = p.rules.find((rule) => rule.id === receipt.ruleId);
    return {
      ...receipt,
      currentRule: p.error
        ? "unknown"
        : !rule
          ? "removed"
          : JSON.stringify(rule) === JSON.stringify(payload.rule)
            ? "present"
            : "changed",
    };
  };
  const readCurrent = (principal: string, request: string, p: Projection) => {
    const r = row(principal, request),
      payload = JSON.parse(r.payload) as Payload;
    let receipt = JSON.parse(r.receipt) as Receipt;
    if (r.stage === "writing")
      receipt = {
        ...receipt,
        stage: "unknown",
        publication: "unknown",
        reason: "publication_completion_unknown",
      };
    if (r.stage === "file_published")
      receipt = {
        ...receipt,
        stage: "partial",
        publication: r.proof ? "proved" : "unknown",
        reason: "publication_recorded_completion_incomplete",
      };
    return {
      receipt: current(receipt, payload, p),
      review: {
        reviewId: payload.reviewId,
        base: payload.base,
        proposed: payload.proposed,
        diff: exactDiff(payload.base, payload.proposed),
        reviewedBytesHash: payload.proposedHash,
        expiresAt: r.expires_at,
        expired: r.expires_at < now(),
        repositoryIdentity: payload.githubIdentity ?? null,
        includesFutureRepositories: payload.rule?.selector.kind === "github_owner",
      },
      policy: p,
      capabilities,
    };
  };
  const read = async (principal: string, request: string) => {
    row(principal, request);
    return options.lock.withLock(BRAIN_LOCK_KEY, async () =>
      readCurrent(principal, request, await refresh()),
    );
  };
  return {
    /** Whether protected Settings preparation can run on this host platform. */
    preparationAvailable,
    /** Whether this host can both prepare and enforce a future origin rule. */
    futureRulesAvailable: () =>
      preparationAvailable() && capabilities.originRules && capabilities.recipientRules,
    /** Stop the policy watch and the recovery retry timer; no later read starts either again. */
    close() {
      closed = true;
      clearInterval(watch);
      watch = undefined;
      clearTimeout(retry);
      retry = undefined;
    },
    /** Snapshot the existing live interpretation; writers fence its generation after waits. */
    ownerPolicy(): ReferenceOwnerPolicy | undefined {
      try {
        const before = generation(),
          p = live.read();
        if (generation() !== before || restrictedViews.has(p)) return;
        return {
          rules: p.rules,
          revision: p.revision,
          policyHash: p.policyHash,
          error: p.error,
          generation: before,
        };
      } catch {
        return;
      }
    },
    live,
    /** Recovery uses durable completion/publication evidence, never preparation
     * expiry as a proxy for publication order. Scope and retention share read's
     * authority, served brain and clock, including expiry during the lock wait. */
    async safetyStatus(
      principal: string,
      session: import("@schlessera/brain-ui-sdk/protocol").SafetySessionKey,
      occurrenceId: string,
    ) {
      authority(principal);
      return options.lock.withLock(BRAIN_LOCK_KEY, async () => {
        authority(principal);
        const select = (present: string[] = []) =>
          options.db
            .query(`SELECT o.request_id FROM trust_settings_operations o
          LEFT JOIN safety_decisions d ON d.request_id=json_extract(o.payload,'$.safetyReview.requestId')
          WHERE o.brain_id=? AND o.principal_id=? AND o.retain_until>=?
          AND json_extract(o.payload,'$.safetyReview.body.occurrenceId')=?
          AND json_extract(o.payload,'$.safetyReview.body.session.sessionId')=?
          AND json_extract(o.payload,'$.safetyReview.body.session.historyOwnerId')=?
          AND json_extract(o.payload,'$.safetyReview.body.session.historyGeneration')=?
          ORDER BY (d.id IS NOT NULL) DESC,
            EXISTS(SELECT 1 FROM json_each(?) present_rule WHERE present_rule.value=json_extract(o.receipt,'$.ruleId')) DESC,
            CASE WHEN o.proof IS NOT NULL THEN 0 WHEN o.stage='writing' OR json_extract(o.receipt,'$.publication')='unknown' THEN 1 ELSE 2 END,
            length(coalesce(json_extract(o.proof,'$.publishedTrustRevision'),'')) DESC,
            coalesce(json_extract(o.proof,'$.publishedTrustRevision'),'') DESC,o.rowid DESC LIMIT 1`)
            .get(
              brain,
              principal,
              now(),
              occurrenceId,
              session.sessionId,
              session.historyOwnerId,
              session.historyGeneration,
              JSON.stringify(present),
            ) as { request_id: string } | null;
        if (!select()) return null;
        const p = await refresh();
        return readSnapshot(options.db, () => {
          const selected = select(p.error ? [] : p.rules.map((rule) => rule.id));
          if (!selected) {
            authority(principal);
            return null;
          }
          try {
            const binding = (JSON.parse(row(principal, selected.request_id).payload) as Payload)
              .safetyReview;
            if (!binding) throw new TrustSettingsError("request_conflict");
            return {
              requestId: selected.request_id,
              binding,
              receipt: readCurrent(principal, selected.request_id, p).receipt,
            };
          } catch (error) {
            if (
              !(error instanceof TrustSettingsError) ||
              error.code !== "unavailable" ||
              error.status !== 404
            )
              throw error;
            authority(principal);
            return null;
          }
        });
      });
    },
    /** Internal binding; ordinary Settings commits cannot publish a combined review. */
    safetyReview(principal: string, request: string) {
      return (JSON.parse(row(principal, request).payload) as Payload).safetyReview;
    },
    /** The other protected publisher already owns the shared brain lock; this
     * takes the trust projection lock inside it. */
    refreshLocked: () => refresh(),
    /** Live trust-only projection for future admissions. Ordinary policy snapshots
     * remain owned by their admitted turn; this never mutates them. */
    async snapshot() {
      return options.lock.withLock(BRAIN_LOCK_KEY, () => refresh());
    },
    /** Historical host publication evidence, not a current identity or source-trust grant. */
    async repositoryApproval(ruleId: string) {
      return options.lock.withLock(BRAIN_LOCK_KEY, async () => {
        const p = await refresh();
        if (p.error) return null;
        const rule = p.rules.find((value) => value.id === ruleId);
        if (
          !rule ||
          (rule.selector.kind !== "github_owner" && rule.selector.kind !== "github_repository")
        )
          return null;
        const row = options.db
          .query(
            "SELECT selector,identity,proof FROM trust_settings_github_boundaries WHERE brain_id=? AND rule_id=?",
          )
          .get(brain, ruleId) as { selector: string; identity: string; proof: string } | null;
        return row && row.selector === JSON.stringify(rule.selector)
          ? {
              identity: JSON.parse(row.identity) as TrustGitHubIdentity,
              proof: JSON.parse(row.proof) as unknown,
            }
          : null;
      });
    },
    async list(principal: string) {
      const access = () => {
        const mutationAllowed = !!options.authority(principal);
        if (!mutationAllowed) {
          const reader = resolvePrincipal(options.db, principal);
          if (
            !reader ||
            !["owner", "agent", "ambient"].includes(reader.kind) ||
            !isUsablePrincipal(reader, now())
          )
            throw new TrustSettingsError("unauthorized", 403);
        }
        return mutationAllowed;
      };
      access();
      const p = await options.lock.withLock(BRAIN_LOCK_KEY, async () => {
        const snapshot = await refresh();
        // Observation-only incarnation tokens, captured with the same policy.
        // The internal stream-fence projection remains non-enumerable.
        return { ...snapshot, instances: { ...(snapshot as LiveProjection).ruleInstances } };
      });
      const mutationAllowed = access();
      return {
        ...p,
        mutationAllowed,
        origins: p.rules.filter((r) => !r.selector.kind.startsWith("github_")),
        repositories: p.rules.filter((r) => r.selector.kind.startsWith("github_")),
        capabilities,
      };
    },
    read,
    async prepare(
      principal: string,
      raw: unknown,
      signal?: AbortSignal,
      safetyReview?: Payload["safetyReview"] | (() => Promise<Payload["safetyReview"]>),
    ) {
      const auth = authority(principal),
        input = TrustPrepareSchema.parse(raw);
      if (!preparationAvailable()) throw new TrustSettingsError("unavailable", 503);
      // Names/IDs supplied by browsers cannot create repository identity proof.
      // Removal remains possible even while repository qualification is unavailable.
      if (
        input.change.action !== "remove" &&
        input.change.rule.selector.kind.startsWith("github_") &&
        !options.github
      )
        throw new TrustSettingsError("repository_identity_unavailable", 503);
      const request = await options.lock.withLock(BRAIN_LOCK_KEY, async () => {
        authority(principal, auth);
        const p = await refresh();
        authority(principal, auth);
        if (p.error) throw new TrustSettingsError("unavailable", 503);
        if (BigInt(p.revision) >= MAX_TRUST_REVISION) throw new TrustSettingsError("capacity", 503);
        if (p.revision !== input.expectedTrustRevision)
          throw new TrustSettingsError("stale_revision");
        if (p.policyHash !== input.expectedPolicyHash) throw new TrustSettingsError("stale_base");
        const change = input.change,
          ruleId = change.action === "remove" ? change.ruleId : change.rule.id;
        const existing = p.rules.find((rule) => rule.id === ruleId);
        if ((change.action === "create") === !!existing)
          throw new TrustSettingsError("request_conflict");
        if (
          change.action === "edit" &&
          JSON.stringify(existing!.selector) !== JSON.stringify(change.rule.selector)
        )
          throw new TrustSettingsError("target_requires_remove_add");
        if (change.action === "edit" && JSON.stringify(existing) === JSON.stringify(change.rule))
          throw new TrustSettingsError("request_conflict");
        const rules = TrustedSourcesSchema.parse(
          change.action === "create"
            ? [...p.rules, change.rule]
            : change.action === "remove"
              ? p.rules.filter((r) => r.id !== ruleId)
              : p.rules.map((r) => (r.id === ruleId ? change.rule : r)),
        );
        let target: AnchoredGovernancePolicy | undefined;
        let base: string | null = null;
        const identity = JSON.stringify(topology(root));
        try {
          target = openGovernancePolicyAnchored(root);
          verifyGovernancePolicyAnchored(target, p.policyHash);
          base = target.bytes?.toString("utf8") ?? null;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT" || p.policyHash !== null)
            throw error;
        } finally {
          target?.close();
        }
        const proposed = edit(base, rules),
          requestId = id(),
          operationId = id();
        let githubIdentity: TrustGitHubIdentity | undefined;
        if (
          change.action !== "remove" &&
          (change.rule.selector.kind === "github_repository" ||
            change.rule.selector.kind === "github_owner")
        ) {
          try {
            const observed = await options.github!.resolve({
              principalId: principal,
              selector: change.rule.selector,
              policyHash: p.policyHash,
              signal,
              current: () => options.authority(principal) === auth,
            });
            authority(principal, auth);
            observed.assertAuthority();
            githubIdentity = observed.identity;
          } catch {
            throw new TrustSettingsError("repository_identity_unavailable", 503);
          }
        }
        if (
          Buffer.byteLength(JSON.stringify({ base, proposed, diff: exactDiff(base, proposed) })) >
          196608
        )
          throw new TrustSettingsError("capacity", 503);
        const basePayload: Payload = {
          input,
          reviewId: id(),
          proposed,
          proposedHash: hash(proposed),
          base,
          topology: identity,
          rule: change.action === "remove" ? null : change.rule,
          ...(githubIdentity ? { githubIdentity } : {}),
        };
        let resolvedSafetyReview: Payload["safetyReview"];
        if (typeof safetyReview === "function") {
          signal?.throwIfAborted();
          const at = now();
          const total = options.db
            .query(
              "SELECT count(*) n, coalesce(sum(payload_bytes + 16384),0) bytes FROM trust_settings_operations WHERE retain_until >= ?",
            )
            .get(at) as { n: number; bytes: number };
          const pending = options.db
            .query(
              "SELECT count(*) n, coalesce(sum(principal_id = ?),0) own FROM trust_settings_operations WHERE brain_id = ? AND stage = 'prepared' AND expires_at >= ? AND retain_until >= ?",
            )
            .get(principal, brain, at, at) as { n: number; own: number };
          if (
            total.n >= 10000 ||
            total.bytes + Buffer.byteLength(JSON.stringify(basePayload)) + 32768 > 16777216 ||
            pending.n >= 256 ||
            pending.own >= 32
          )
            throw new TrustSettingsError("capacity", 503);
          resolvedSafetyReview = await safetyReview();
        } else {
          resolvedSafetyReview = safetyReview;
        }
        const payload: Payload = {
          ...basePayload,
          ...(resolvedSafetyReview ? { safetyReview: resolvedSafetyReview } : {}),
        };
        const receipt: Receipt = {
          version: 1,
          requestId,
          operationId,
          stage: "prepared",
          publication: "not_published",
          ruleId,
          publishedTrustRevision: null,
          currentRule: "unknown",
          enforcement: "unavailable",
          reason: null,
        };
        const inserted = await call(
          "insert",
          {
            requestId,
            brainId: brain,
            principalId: principal,
            authority: auth,
            expires: now() + 900000,
            retain: now() + 86400000,
            payload: JSON.stringify(payload),
            receipt: JSON.stringify(receipt),
          },
          now(),
        );
        if (inserted === "capacity") throw new TrustSettingsError("capacity", 503);
        await options.checkpoint?.("prepared");
        return requestId;
      });
      return read(principal, request);
    },
    async commit(
      principal: string,
      raw: unknown,
      signal?: AbortSignal,
      safety?: { binding: NonNullable<Payload["safetyReview"]>; check(): void },
    ) {
      const input: Commit = TrustCommitSchema.parse(raw);
      row(principal, input.requestId);
      // The trust projection lock spans the base check, publication and the
      // post-publication projection: no other refresh can interleave a revision.
      await options.lock.withLock(BRAIN_LOCK_KEY, () =>
        options.lock.withLock(TRUST_PROJECTION_LOCK_KEY, async () => {
          const r = row(principal, input.requestId),
            payload = JSON.parse(r.payload) as Payload;
          if (JSON.stringify(payload.safetyReview) !== JSON.stringify(safety?.binding))
            throw new TrustSettingsError("request_conflict");
          if (
            payload.reviewId !== input.reviewId ||
            payload.proposedHash !== input.reviewedBytesHash
          )
            throw new TrustSettingsError("request_conflict");
          if (r.stage !== "prepared") return; // Readback only, including uncertain writes.
          if (r.expires_at < now()) throw new TrustSettingsError("request_expired");
          const receipt = JSON.parse(r.receipt) as Receipt;
          let published = false,
            proved = false,
            publicationOpen = true;
          const created: string[] = [];
          let target: AnchoredGovernancePolicy | undefined;
          const save = (
            stage: string,
            proof: string | null = null,
            boundary?: { brain: string; ruleId: string; selector: string; identity: string },
          ) =>
            call("stage", input.requestId, stage, JSON.stringify(receipt), proof, now(), boundary);
          try {
            const p = await project();
            row(principal, input.requestId);
            if (p.error || p.revision !== payload.input.expectedTrustRevision)
              throw new TrustSettingsError("stale_revision");
            if (p.policyHash !== payload.input.expectedPolicyHash)
              throw new TrustSettingsError("stale_base");
            if (BigInt(p.revision) >= MAX_TRUST_REVISION)
              throw new TrustSettingsError("capacity", 503);
            await save("writing");
            await options.checkpoint?.("writing");
            if (!matchesTopology(root, payload.topology, false))
              throw new TrustSettingsError("stale_base");
            target = openGovernancePolicyAnchored(root, { create: p.policyHash === null, created });
            let identityAuthority: (() => void) | undefined;
            const check = () => {
              signal?.throwIfAborted();
              if (!publicationOpen) throw new TrustSettingsError("publication_failed");
              safety?.check();
              row(principal, input.requestId);
              identityAuthority?.();
              if (r.expires_at < now()) throw new TrustSettingsError("request_expired");
              if (!matchesTopology(root, payload.topology, true))
                throw new TrustSettingsError("stale_base");
              verifyGovernancePolicyAnchored(target!, p.policyHash);
            };
            let publication: Promise<void> | undefined;
            await options.observe(
              receipt.operationId,
              (
                publish = async (write) => {
                  write();
                },
              ) => {
                if (publication || !publicationOpen)
                  throw new TrustSettingsError("request_conflict");
                publication = (async () => {
                  // The journal's own queue/observation waits precede the fresh
                  // metadata read. Journal attribution then checkpoints intervening
                  // edits before the synchronous authority/publication fence.
                  if (
                    payload.rule &&
                    (payload.rule.selector.kind === "github_repository" ||
                      payload.rule.selector.kind === "github_owner")
                  ) {
                    if (!payload.githubIdentity || !options.github)
                      throw new TrustSettingsError("repository_identity_unavailable", 503);
                    const observed = await options.github.resolve({
                      principalId: principal,
                      selector: payload.rule.selector,
                      policyHash: p.policyHash,
                      signal,
                      current: () =>
                        publicationOpen &&
                        options.authority(principal) === r.authority &&
                        r.expires_at >= now(),
                    });
                    if (
                      JSON.stringify(observed.identity) !== JSON.stringify(payload.githubIdentity)
                    )
                      throw new TrustSettingsError("repository_identity_changed");
                    identityAuthority = observed.assertAuthority;
                  }
                  await publish(() => {
                    identityAuthority?.();
                    publishProtectedPolicy(
                      target!,
                      Buffer.from(payload.proposed),
                      p.policyHash,
                      check,
                      () => {
                        published = true;
                      },
                    );
                  });
                })();
                // Preserve a rejected callback even if an older host observer
                // forgets to await it; this invocation still joins it below.
                void publication.catch(() => {});
                return publication;
              },
            );
            if (!publication) throw new TrustSettingsError("publication_failed");
            await publication;
            if (!published) throw new TrustSettingsError("publication_failed");
            await options.checkpoint?.("renamed");
            // The proof is written only after THIS invocation's atomic publication
            // and directory fsync, never inferred by comparing current bytes.
            receipt.stage = "file_published";
            receipt.publication = "proved";
            receipt.publishedTrustRevision = String(BigInt(p.revision) + 1n);
            await save(
              "file_published",
              JSON.stringify({
                operationId: receipt.operationId,
                principal,
                brain,
                authority: r.authority,
                policyRoot:
                  options.ownerRoot?.path === root &&
                  options.ownerRoot.device === target.directories[0]!.dev &&
                  options.ownerRoot.inode === target.directories[0]!.ino
                    ? options.ownerRoot.native
                    : null,
                baseHash: p.policyHash,
                expectedTrustRevision: p.revision,
                publishedTrustRevision: receipt.publishedTrustRevision,
                reviewedBytesHash: payload.proposedHash,
                ...(payload.githubIdentity ? { githubIdentity: payload.githubIdentity } : {}),
              }),
              payload.githubIdentity && payload.rule
                ? {
                    brain,
                    ruleId: payload.rule.id,
                    selector: JSON.stringify(payload.rule.selector),
                    identity: JSON.stringify(payload.githubIdentity),
                  }
                : undefined,
            );
            proved = true;
            await options.checkpoint?.("file_published");
            const latest = await project();
            row(principal, input.requestId);
            if (latest.policyHash === payload.proposedHash)
              receipt.publishedTrustRevision = latest.revision;
            const changedRule = payload.rule ?? p.rules.find((rule) => rule.id === receipt.ruleId);
            const supported =
              options.originEnforcement === true &&
              !latest.error &&
              latest.policyHash === payload.proposedHash &&
              (changedRule?.selector.kind === "web_origin" ||
                changedRule?.selector.kind === "tunnel_authority");
            receipt.enforcement = supported ? "enforced" : "unavailable";
            receipt.stage = supported ? "committed" : "partial";
            receipt.reason = supported ? null : "policy_saved_runtime_enforcement_unavailable";
            await save("committed");
            await options.checkpoint?.("committed");
          } catch (error) {
            publicationOpen = false;
            receipt.stage = proved ? "partial" : published ? "unknown" : "refused";
            receipt.publication = proved ? "proved" : published ? "unknown" : "not_published";
            receipt.reason =
              error instanceof TrustSettingsError
                ? error.code
                : error instanceof ReferenceTransportError && !published
                  ? "repository_identity_unavailable"
                  : published
                    ? "recording_failed"
                    : "publication_failed";
            await save(receipt.stage);
          } finally {
            publicationOpen = false;
            target?.close();
            if (!published)
              for (const path of created.reverse()) {
                try {
                  rmdirSync(path);
                } catch {
                  /* Concurrent content remains. */
                }
              }
          }
        }),
      );
      return read(principal, input.requestId);
    },
  };
}
export type TrustSettings = ReturnType<typeof createTrustSettings>;
