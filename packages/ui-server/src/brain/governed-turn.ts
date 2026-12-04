import { diagnosticInterval } from "@schlessera/brain-ui-sdk/internal";
import { indexFailureLog } from "./index-failure.js";
import { recordIndexUpdate, type IndexUpdateReceipt } from "./index-update-receipt.js";
/** Hosted turn admission and reconciliation; no repository code runs here. */
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { KeyedLock } from "@schlessera/brain-ui-sdk/server";
import type { PhaseTimer } from "../activity/turn-lifecycle.js";
import {
  assertManagedTurnStartupView,
  prepareNativeWorkerStartupView,
  createNativeBrainManagerClient,
  prepareWorkerSandboxAsync,
  takeAdmissionWalk,
  workerProfile,
  type WorkerSandbox,
  type WorkerStartupView,
} from "@schlessera/brain-host-runtime/internal";
import type { HostExecution } from "./host-execution.js";
import { assertReconciled, type Reconciliation } from "./governed-manifest.js";
import { protectedPaths } from "@schlessera/brain-common/internal/protected-paths";
import {
  exposedAnything,
  exposureConflicts,
  governancePolicyReaderFor,
  maskedInBoth,
  ProviderContinuationRefusedError,
  ProviderPolicyRefusedError,
  ProviderRecipientRefusedError,
  providerDeniedFolders,
  providerDeniedTypes,
  providerMaskedFolders,
  providerTypeSelectors,
  retainedFolderRoots,
  uncoveredFolders,
  unsupportedProviderSelectors,
  type ProviderExposure,
  type TurnGovernancePolicy,
} from "./governance-policy.js";
import type { ProviderExposures } from "./provider-exposure.js";
import { providerRecipient } from "./provider-recipients.js";
import {
  buildPrivateIndex,
  createPrivateIndexDirectory,
  removePrivateIndexDirectory,
  updatePrivateIndex,
} from "./private-index.js";
import {
  createPrivateIndexCache,
  privateIndexBuildFolders,
  type PrivateIndexAdvance,
  type PrivateIndexDiffer,
  type PrivateIndexOutcome,
} from "./private-index-cache.js";
import { privateIndexArgv } from "./client.js";
import { translateProviderTypesInView } from "./provider-types.js";
import { providerHardlinks } from "./provider-hardlinks.js";
import { ensureRetainedDirectories } from "./index-directory.js";
import type { IndexBatch } from "./index-batch.js";
import { nativeStartupReleases } from "./native-startup-releases.js";
import { createTurnDataTree, type TurnDataTree } from "./turn-data-tree.js";

export interface GovernedTurnHold {
  readonly sandbox: WorkerSandbox;
  readonly policy: TurnGovernancePolicy;
  /** The folders each selected type was translated to; host tools name the rule from it (#2690). */
  readonly typeFolders?: Readonly<Record<string, readonly string[]>>;
  readonly startupView?: WorkerStartupView;
  /**
   * The configured native manager acquired this turn's startup view with its
   * stage operations, so the turn runs on the turn egress proxy (#1665).
   * Always `true`: admission refuses any other turn (#3314).
   */
  readonly managedStorage: boolean;
  /** How the turn's private index was made: a clean build, or a reused or updated base (#2833). */
  readonly privateIndex?: PrivateIndexOutcome;
  /**
   * The turn's data tree (#2848): every turn that does not read the live
   * brain, and every masked turn, whose private index it keeps current (#2846).
   */
  readonly dataTree?: TurnDataTree;
  /** Call only once every worker has exited. Quarantine precedes gate release. */
  end(): Promise<Reconciliation | null>;
}
/** Who a turn's inference reaches and which conversation it continues (#2695). */
export interface GovernedTurnRoute {
  /** Session preference frozen before the first admission await. */
  readonly codeChanges?: boolean;
  /**
   * The exact origin the turn's host inference relay will forward to, from
   * its backend. It names the recipient only on managed native storage, where
   * the relay runs, and the turn's relay then refuses any other origin.
   */
  readonly inferenceOrigin?: string;
  /** The session this turn resumes; absent for a new conversation. */
  readonly sessionId?: string;
  /** Sessions whose provider history this new conversation continues: a handoff's source. */
  readonly inherit?: readonly string[];
}
export interface GovernedTurns {
  /** `timing` receives each admission step (#3355); a failed step is left unended. */
  begin(
    turnId: string,
    signal: AbortSignal,
    origin?: "interactive" | "voice",
    preference?: "governed" | "strict",
    route?: GovernedTurnRoute,
    timing?: PhaseTimer,
  ): Promise<GovernedTurnHold>;
  /** A new conversation was named: what its first turn was shown belongs to it (#2695). */
  bindSession(turnId: string, sessionId: string): Promise<void>;
  /** What earlier turns of these sessions showed their recipients (#2695). */
  exposures(sessionIds: readonly string[]): Promise<ProviderExposure[]>;
  /**
   * Whether this session's history may hold a folder the current policy hides
   * from a run with no proven recipient (#2726): the policy masks provider
   * folders, and the session has no born-masked lineage covering them.
   */
  unprovenHistory(sessionId: string): Promise<boolean>;
  /** Display facts use the same process-local last-valid reader as admission. */
  facts(origin?: "interactive" | "voice"): {
    policyProfile: "governed" | "strict";
    policy: TurnGovernancePolicy;
  };
  /** Deferred maintenance, serialized with application/CLI mutations. */
  refresh(lock: KeyedLock, turnId?: string): void;
  /** Stop new deferred refreshes and drain the current worker before state closes. */
  close(): Promise<void>;
}

export function createGovernedTurns(options: {
  nativeManager: ReturnType<typeof createNativeBrainManagerClient>;
  brainPath: string;
  execution: HostExecution;
  profile: "governed" | "strict";
  maskPaths: readonly string[];
  index: (lock: KeyedLock) => Promise<unknown>;
  report: (message: string) => void;
  indexReceipt?: (receipt: IndexUpdateReceipt, turnIds: string[]) => unknown;
  indexCancellation?: readonly AbortSignal[];
  /** Settles once the record has committed; admission waits for it (#2850). */
  recordPolicy?: (
    turnId: string,
    origin: "interactive" | "voice",
    profile: "governed" | "strict",
    policy: TurnGovernancePolicy,
  ) => void | Promise<unknown>;
  /** The CLI argv that reads a restricted turn's taxonomy and builds its private index; default: the brain's packaged CLI. */
  privateIndexCommand?: readonly string[];
  /**
   * Where each conversation's shown provider folders are recorded (#2695).
   * Without it no recipient is proven, so every provider folder stays masked.
   */
  exposures?: ProviderExposures;
  /** Operator-named gateway origins (`BRAIN_UI_PROVIDER_RECIPIENT_ORIGINS`). */
  recipientOrigins?: ReadonlyMap<string, string>;
  /** How long provider folder admission waits for an earlier writer to finish; default `PEER_FOLDER_PLAN_WAIT_MS`. */
  peerFolderPlanWaitMs?: number;
  /** How two startup views are compared for private index reuse; default the native send delta. */
  privateIndexDiffer?: PrivateIndexDiffer;
  /** What each off-turn advance of the private index bases did (#2833). */
  onPrivateIndexAdvance?: (results: PrivateIndexAdvance[]) => void;
  /** The host's deferred index updates: what a turn's checkpoint index may still lack (#2848). */
  indexBatch?: IndexBatch;
  /** How a turn's data tree updates its index and plans captures; default a credential-free worker. Tests only. */
  turnIndexUpdate?: Parameters<typeof createTurnDataTree>[0]["update"];
  turnPlan?: Parameters<typeof createTurnDataTree>[0]["plan"];
}): GovernedTurns {
  const startupReleases = nativeStartupReleases(options.nativeManager);
  const policyReader = governancePolicyReaderFor(options.brainPath);
  const canonicalBrain = (() => {
    try {
      return realpathSync(options.brainPath);
    } catch {
      return options.brainPath;
    }
  })();
  const privateIndexes = createPrivateIndexCache({
    report: options.report,
    ...(options.privateIndexDiffer ? { differ: options.privateIndexDiffer } : {}),
    ...(options.onPrivateIndexAdvance ? { onAdvance: options.onPrivateIndexAdvance } : {}),
  });
  // After the post-turn refresh, off the turn path: every kept private index
  // base is brought to a fresh checkpoint of the live brain, so the next warm
  // turn usually finds it unchanged even after a turn added notes (#2833).
  const assertReadable = (
    availability: ReturnType<
      HostExecution["boundary"]["governed"]
    > = options.execution.boundary.governed(),
  ) => {
    if (
      !availability.available &&
      [
        "private_state_unverified",
        "private_state_exposed",
        "private_state_in_brain",
        "database_in_brain",
      ].includes(availability.reason)
    )
      throw Object.assign(new Error(`${availability.reason}: ${availability.detail}`), {
        reason: availability.reason,
      });
  };
  const advance = () =>
    void privateIndexes
      .advance((signal) =>
        prepareNativeWorkerStartupView(options.brainPath, options.nativeManager, signal),
      )
      .catch((error) => options.report(`private index advance failed: ${String(error)}`));
  let current: Promise<unknown> | undefined;
  let again = false;
  let closing = false;
  const refreshTurns = new Set<string>();
  const refresh = (lock: KeyedLock, turnId?: string): void => {
    if (closing) return;
    if (turnId) refreshTurns.add(turnId);
    if (current) {
      again = true;
      return;
    }
    again = false;
    const turns = [...refreshTurns];
    refreshTurns.clear();
    current = recordIndexUpdate(
      () => options.index(lock),
      (receipt) => options.indexReceipt?.(receipt, turns),
      options.indexCancellation,
    )
      .catch((error) => {
        if (!options.indexCancellation?.some((signal) => signal.aborted && signal.reason === error))
          options.report(indexFailureLog("governed index refresh failed", error));
      })
      .finally(() => {
        current = undefined;
        if (again) refresh(lock);
        else if (!closing) advance();
      });
  };
  async function begin(...args: Parameters<GovernedTurns["begin"]>): Promise<GovernedTurnHold> {
    // No gate row or native view exists while qualification admission waits.
    const qualification = await startupReleases.qualify(args[1]);
    try {
      return await admit(args, qualification);
    } finally {
      qualification.release();
    }
  }
  async function admit(
    args: Parameters<GovernedTurns["begin"]>,
    qualification: { release(): void },
  ): Promise<GovernedTurnHold> {
    let releaseSlot: Awaited<ReturnType<typeof startupReleases.reserve>> | undefined;
    const [turnId, signal, origin = "interactive", preference, route, timing] = args;

    const step = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
      const end = diagnosticInterval(() => timing?.(name));
      const result = await work();
      end?.();
      return result;
    };
    const gate = options.execution.gate();
    const manifests = options.execution.manifests();
    if (!gate || !manifests)
      throw new Error("Hosted turns require the writer gate and durable manifests");
    // Governed turns that end from here on may have written into this
    // turn's checkpoints before their quarantine (#2699).
    const since = Date.now();
    let hold = await step("gate_acquire", () =>
      gate.acquire("shared", `turn:${turnId}`, { signal, turn: true }),
    );
    let startupView: WorkerStartupView | undefined,
      privateIndex: string | undefined,
      indexOutcome: PrivateIndexOutcome | undefined;
    // A governed masked turn's own checkpoint, kept only to update its private index (#2846).
    let indexView: WorkerStartupView | undefined, dataTree: TurnDataTree | undefined;
    const discardPrivateIndex = () => {
      if (privateIndex) {
        const dir = privateIndex;
        privateIndex = undefined;
        removePrivateIndexDirectory(dir);
      }
    };
    let gateReleased = false;
    const releaseGate = async () => {
      if (!gateReleased) {
        gateReleased = true;
        await hold.release();
      }
    };
    const disposeOwnedView = async (view: WorkerStartupView) => {
      // Retained consumers and failed admissions are excluded from the
      // ordinary release backlog. Try their own deletion without a slot.
      const started = performance.now();
      try {
        await view.cleanup();
      } catch (error) {
        startupReleases.adoptFailed(turnId, view, error, performance.now() - started);
      }
    };
    const release = async () => {
      await releaseGate();
      releaseSlot?.release();
      releaseSlot = undefined;
      try {
        await dataTree?.close();
      } finally {
        try {
          if (startupView) {
            await disposeOwnedView(startupView);
            startupView = undefined;
          }
        } finally {
          try {
            if (indexView) {
              await disposeOwnedView(indexView);
              indexView = undefined;
            }
          } finally {
            discardPrivateIndex();
          }
        }
      }
    };
    // Marked before the checkpoint: its index may lack what is queued (#2848).
    const watermark = options.indexBatch?.watermark();
    try {
      const policy = policyReader.load();
      startupView = await step("startup_checkpoint", () =>
        prepareNativeWorkerStartupView(options.brainPath, options.nativeManager, signal),
      );
      // Every governed and strict turn runs on the turn egress proxy and the
      // host inference relay (#1665), which need a view the configured native
      // manager acquired with its stage operations. Boot refuses a host
      // without managed native storage (#1793); a turn whose view still lacks
      // it is refused here, never run on its own network (#3314).
      assertManagedTurnStartupView(startupView);
      signal.throwIfAborted();
      const availability = await step("boundary_prepare", () =>
        options.execution.boundary.prepare(signal, startupView!, timing),
      );
      assertReadable(availability);
      // A provider rule masks its folders from every turn whose recipient it
      // does not allow (#1668). Only the exact origin of the host inference
      // relay proves a recipient (#2695); any other turn is denied every
      // folder. A masked
      // turn indexes into its own directory from the masked view. A selector
      // that does not map exactly onto folders refuses admission (#2694).
      const recipient =
        options.exposures && route?.inferenceOrigin
          ? providerRecipient(route.inferenceOrigin, options.recipientOrigins)
          : undefined;
      const refused = unsupportedProviderSelectors(policy.policy);
      const types = providerTypeSelectors(policy.policy);
      const translate = (view: WorkerStartupView) =>
        translateProviderTypesInView({
          brainPath: options.brainPath,
          policy: policy.policy,
          view,
          maskPaths: options.maskPaths,
          signal,
          appeared: (root) => manifests.appearedIn(root, since),
          ...(options.privateIndexCommand ? { command: options.privateIndexCommand } : {}),
        });
      let typeFolders: Record<string, string[]> = {};
      if (types.length && !refused.length) {
        const translated = await step("type_translation", () => translate(startupView!));
        refused.push(...translated.refused);
        typeFolders = translated.folders;
      }
      if (refused.length) throw new ProviderPolicyRefusedError(refused);
      const typeFolderList = [...new Set(Object.values(typeFolders).flat())].sort();
      // Writers admitted later, by any process and after a restart, plan
      // these folders while the policy is unchanged (#2836).
      if (types.length) await gate.rememberTypeFolders(policy.hash, typeFolderList);
      const providerFolders = providerMaskedFolders(policy.policy, typeFolders);
      const maskedFolders = providerDeniedFolders(policy.policy, typeFolders, recipient);
      // A conversation's provider history keeps what its earlier turns, or a
      // handoff's source, were shown; this turn's recipient would receive it.
      const continued = [...(route?.sessionId ? [route.sessionId] : []), ...(route?.inherit ?? [])];
      await step("exposure_settle", async () => options.exposures?.settled());
      const inherited = route?.inherit?.length
        ? (options.exposures?.forSessions(route.inherit) ?? [])
        : [];
      const conflicts = exposureConflicts(
        continued.length ? (options.exposures?.forSessions(continued) ?? []) : [],
        maskedFolders,
      );
      if (conflicts.length) throw new ProviderRecipientRefusedError(conflicts, recipient);
      // A masked turn continues a conversation only if every folder it masks
      // was masked from every earlier turn of it, or of a handoff's source
      // (#2726). Only a conversation born masked has that record; one from
      // before the policy, or without a record, refuses before its history
      // is copied anywhere. A matching policy is no proof.
      const lineages = continued.map((id) => options.exposures?.maskedThroughout(id));
      if (maskedFolders.length)
        for (const always of lineages) {
          const uncovered = uncoveredFolders(maskedFolders, always ?? []);
          if (uncovered.length)
            throw new ProviderContinuationRefusedError(
              uncovered,
              always ? "shown" : "unrecorded",
              !route?.sessionId,
            );
        }
      // Born masked, or continuing a lineage: this turn's own masked set
      // narrows it, on an allowed route too. A handoff starts its own from
      // what its source kept masked.
      const lineage = !continued.length
        ? maskedFolders.length
          ? maskedFolders
          : undefined
        : lineages.every((always) => always !== undefined)
          ? lineages.reduce<string[]>((kept, always) => maskedInBoth(kept, always!), maskedFolders)
          : undefined;
      const folderPaths = (await step("folder_retention", async () =>
        hold.retainFolders?.(retainedFolderRoots(policy.policy, typeFolderList)),
      )) ?? [
        ...new Set([
          ...(hold.folderPaths ?? []),
          ...retainedFolderRoots(policy.policy, typeFolderList),
        ]),
      ];
      const confirmReacquiredPlan = async () => {
        const returned =
          (await hold.retainFolders?.(folderPaths)) ?? hold.folderPaths ?? folderPaths;
        const canonical = (paths: readonly string[]) => JSON.stringify([...new Set(paths)].sort());
        if (canonical(returned) !== canonical(folderPaths))
          throw new Error(
            "Writer folder plan changed while admission reacquired its gate; retry with a fresh admission.",
          );
      };
      // Retention needs the directory to exist; the host creates the index
      // and cache directories (never a provider folder) before the layout
      // is resolved. An alias or file under a name stays for the resolver
      // to refuse.
      try {
        ensureRetainedDirectories(options.brainPath, folderPaths);
      } catch {
        /* resolver refuses */
      }
      const requested =
        options.profile === "strict" || (origin === "interactive" && preference === "strict")
          ? "strict"
          : policy.policy.profiles[origin];
      const selected = requested === "governed" && !availability.available ? "strict" : requested;
      // Whatever resolution did with it, the admission's walk receipt ends with
      // it: a later command with this view walks (#4973 r8 F115).
      const resolveSandbox = async () => {
        try {
          return await prepareWorkerSandboxAsync(options.brainPath, {
            timing,
            profile: selected,
            codeChanges: route?.codeChanges === true,
            protectedPaths: protectedPaths(policy.policy),
            folderPaths,
            maskPaths: options.maskPaths,
            maintenance: { ...options.execution.boundary.maintenance, startupView },
          });
        } finally {
          takeAdmissionWalk(startupView!);
        }
      };
      let resolved = await step("sandbox_resolve", resolveSandbox);
      const missingWritableRoot = () =>
        resolved.areas.find(
          (area) =>
            (area.mount.writable || area.mount.readOnlyPath) &&
            !lstatSync(join(startupView!.root, area.rel), { throwIfNoEntry: false })?.isDirectory(),
        );
      // Host setup may create scratch after the initial admission checkpoint.
      // Refresh only those first-turn sealed consumers, then validate against
      // the refreshed complete view. Two fixed area roots, no inventory walk.
      if (workerProfile(resolved) !== "governed" && missingWritableRoot()) {
        await releaseGate();
        await disposeOwnedView(startupView);
        startupView = undefined;
        hold = await step("gate_reacquire_refresh", () =>
          gate.acquire("shared", `turn:${turnId}`, { signal, turn: true }),
        );
        gateReleased = false;
        if (policyReader.load().hash !== policy.hash)
          throw new Error(
            "Governance policy changed during admission; retry with its current policy.",
          );
        await confirmReacquiredPlan();
        assertReadable();
        startupView = await step("startup_checkpoint_refresh", () =>
          prepareNativeWorkerStartupView(options.brainPath, options.nativeManager, signal),
        );
        signal.throwIfAborted();
        resolved = await step("sandbox_resolve_refresh", resolveSandbox);
        const missing = missingWritableRoot();
        if (missing)
          throw new Error(
            `The immutable worker checkpoint does not include qualified ${missing.rel} after host setup; retry admission once concurrent setup has settled.`,
          );
        // The turn runs on this newer checkpoint, so its types are judged
        // again there; retention was planned for the first translation.
        if (types.length) {
          const again = await step("type_translation_refresh", () => translate(startupView!));
          if (again.refused.length) throw new ProviderPolicyRefusedError(again.refused);
          if (
            JSON.stringify(providerMaskedFolders(policy.policy, again.folders)) !==
            JSON.stringify(providerMaskedFolders(policy.policy, typeFolders))
          )
            throw new Error(
              "The brain's document types changed during turn admission; retry once concurrent changes have settled.",
            );
          // The same folders, but the newer translation names their types (#2690).
          typeFolders = again.folders;
        }
      }
      if (workerProfile(resolved) === "governed" && folderPaths.length) {
        if (!hold.assertPeerFolderPlans)
          throw new Error(
            "Provider folder admission cannot check active peer plans with this writer gate; retry using the qualified gate",
          );
        // A writer admitted before this turn retained its folders, such as
        // one started with the server before any turn had translated a type
        // selector, finishes rather than refusing the turn (#2832).
        await step("peer_folder_plans", async () => {
          if (hold.waitForPeerFolderPlans)
            await hold.waitForPeerFolderPlans(folderPaths, {
              signal,
              ...(options.peerFolderPlanWaitMs !== undefined
                ? { timeoutMs: options.peerFolderPlanWaitMs }
                : {}),
            });
          else await hold.assertPeerFolderPlans!(folderPaths);
        });
      }
      const commandPolicy = Object.freeze({
        hash: policy.hash,
        outwardAllow: Object.freeze(
          policy.policy.outward.allow.map((rule, index) =>
            Object.freeze({
              ...rule,
              remotes: Object.freeze([...rule.remotes]),
              index: policy.outwardRuleIndices[index]!,
            }),
          ),
        ),
        deny: Object.freeze(
          policy.policy.commands.deny.map((rule, index) =>
            Object.freeze({ ...rule, index: policy.commandRuleIndices.deny[index]! }),
          ),
        ),
        confirm: Object.freeze(
          policy.policy.commands.confirm.map((rule, index) =>
            Object.freeze({ ...rule, index: policy.commandRuleIndices.confirm[index]! }),
          ),
        ),
      });
      if (workerProfile(resolved) !== "governed" || maskedFolders.length) {
        releaseSlot?.release();
        releaseSlot = undefined;
      }
      if (maskedFolders.length) {
        // A mask hides names, not inodes (#2700). The private index below is
        // built from the final checkpoint; a governed worker also sees the
        // live brain, which may differ from it.
        const roots = [
          startupView!.root,
          ...(workerProfile(resolved) === "governed" ? [options.brainPath] : []),
        ];
        const hardlinks = [
          ...new Map(
            roots
              .flatMap((root) => providerHardlinks(root, maskedFolders))
              .map((link) => [link.path, link]),
          ).values(),
        ];
        if (hardlinks.length) throw ProviderPolicyRefusedError.hardlinks(hardlinks);
        privateIndex = createPrivateIndexDirectory();
        // Reused only when the base provably indexes to what a clean build
        // of this final view would (#2833); otherwise built from nothing.
        const runOn = (view: WorkerStartupView, index: string, runSignal: AbortSignal) => ({
          brainPath: options.brainPath,
          startupView: view,
          folders: privateIndexBuildFolders(maskedFolders, view.root),
          index,
          maskPaths: options.maskPaths,
          signal: runSignal,
          ...(options.privateIndexCommand ? { command: options.privateIndexCommand } : {}),
        });
        const run = runOn(startupView!, privateIndex, signal),
          indexDirectory = privateIndex;
        indexOutcome = await step("private_index", () =>
          privateIndexes.prepare({
            startupView: startupView!,
            index: indexDirectory,
            signal,
            identity: {
              brain: canonicalBrain,
              policyHash: policy.hash,
              folders: maskedFolders,
              ...(recipient ? { recipient } : {}),
              maskPaths: options.maskPaths,
              command: privateIndexArgv(options.brainPath, options.privateIndexCommand),
            },
            build: () => buildPrivateIndex(run),
            update: () => updatePrivateIndex(run),
            runner: (view, index, runSignal) => {
              const next = runOn(view, index, runSignal);
              return {
                build: () => buildPrivateIndex(next),
                update: () => updatePrivateIndex(next),
              };
            },
          }),
        );
        if (indexOutcome.kind === "partial")
          options.report(
            `turn ${turnId} starts with an incomplete private search index: ${indexOutcome.detail}`,
          );
      }
      // A turn allowed every provider folder keeps empty masks, so whatever
      // every provider-rule turn hides regardless of recipient still applies.
      const providerMasks = privateIndex
        ? Object.freeze({ folders: Object.freeze(maskedFolders), index: privateIndex })
        : providerFolders.length
          ? Object.freeze({ folders: Object.freeze([] as string[]) })
          : undefined;
      const inferenceRecipient =
        recipient !== undefined && providerFolders.length
          ? Object.freeze({ name: recipient, origin: route!.inferenceOrigin! })
          : undefined;
      // Every turn that does not read the live brain gets a data tree with
      // this turn's own applications (#2848); a masked one keeps its private
      // index current from it (#2846). Built from this final checkpoint.
      if (workerProfile(resolved) !== "governed" || privateIndex) {
        dataTree = await step("data_tree", () =>
          createTurnDataTree({
            brainPath: options.brainPath,
            view: startupView!,
            maskPaths: options.maskPaths,
            mount: workerProfile(resolved) !== "governed",
            signal,
            inspectWorkspaces: resolved.areas.some(
              (area) =>
                area.name === "workspaces" &&
                !area.mount.writable &&
                Boolean(area.mount.readOnlyPath),
            ),
            ...(privateIndex
              ? {
                  index: privateIndex,
                  masks: {
                    folders: maskedFolders,
                    buildFolders: privateIndexBuildFolders(maskedFolders, startupView!.root),
                    types: providerDeniedTypes(policy.policy, recipient),
                  },
                }
              : {}),
            // A recipient allowed every folder still never sees the generated-text caches.
            providerRules: providerFolders.length > 0,
            pending: watermark?.paths() ?? [],
            ...(options.turnIndexUpdate ? { update: options.turnIndexUpdate } : {}),
            ...(options.turnPlan ? { plan: options.turnPlan } : {}),
          }),
        );
      }
      const sandbox = {
        ...resolved,
        commandPolicy,
        scopePolicy: policy.policy.scope,
        ...(providerMasks ? { providerMasks } : {}),
        ...(inferenceRecipient ? { inferenceRecipient } : {}),
        ...(dataTree?.mount ? { dataTree: dataTree.mount } : {}),
        ...(!availability.available && requested === "governed"
          ? { fallbackReason: availability.detail }
          : {}),
      };
      const governed = workerProfile(sandbox) === "governed";
      if (governed && !dataTree) {
        releaseSlot ??= await step("startup_release_reserve", async () =>
          startupReleases.tryReserve(signal),
        );
        if (!releaseSlot) {
          // Keep one of the two qualification owners while waiting. This
          // bounds pinned qualifications, and no peer sees an unplanned row.
          await releaseGate();
          releaseSlot = await step("startup_release_reserve", () =>
            startupReleases.reserve(signal),
          );
          hold = await step("gate_reacquire", () =>
            gate.acquire("shared", `turn:${turnId}`, { signal, turn: true }),
          );
          gateReleased = false;
          if (policyReader.load().hash !== policy.hash)
            throw new Error(
              "Governance policy changed during admission; retry with its current policy.",
            );
          await confirmReacquiredPlan();
          if (folderPaths.length) {
            if (hold.waitForPeerFolderPlans)
              await hold.waitForPeerFolderPlans(folderPaths, {
                signal,
                ...(options.peerFolderPlanWaitMs !== undefined
                  ? { timeoutMs: options.peerFolderPlanWaitMs }
                  : {}),
              });
            else await hold.assertPeerFolderPlans!(folderPaths);
          }
        }
      }
      await step("record_policy", async () =>
        options.recordPolicy?.(turnId, origin, governed ? "governed" : "strict", policy),
      );
      if (policy.errors.length)
        options.report(
          `Governance policy invalid; using ${policy.source}: ${policy.errors.join("; ")}`,
        );
      for (const warning of policy.warnings)
        options.report(`Governance policy warning: ${warning}`);
      // The final checkpoint may have replaced the first; it must be managed too.
      assertManagedTurnStartupView(startupView);
      if (governed) {
        if (dataTree) indexView = startupView;
        else {
          if (!releaseSlot)
            throw new Error("A governed startup handoff lacks its release reservation");
          await step("startup_view_cleanup", async () => {
            releaseSlot!.handoff(turnId, startupView!);
            releaseSlot = undefined;
          });
        }
        startupView = undefined;
      }
      // The view now belongs to a retaining consumer or its release owner.
      qualification.release();
      signal.throwIfAborted();
      // Recorded before the turn can read anything; a new conversation's rows bind when it is named.
      const shown: ProviderExposure | undefined = inferenceRecipient
        ? { recipient: inferenceRecipient.name, visible: providerFolders, hidden: maskedFolders }
        : undefined;
      // Each commits before the turn goes on (#2850).
      await step("exposure_records", async () => {
        for (const exposure of [...inherited, ...(shown && exposedAnything(shown) ? [shown] : [])])
          await options.exposures!.record(turnId, route?.sessionId ?? null, exposure);
        // A turn that fails later in admission still narrows: that only refuses more.
        if (lineage && route?.sessionId)
          await options.exposures?.narrowMasked(turnId, route.sessionId, lineage);
        else if (lineage) await options.exposures?.startMasked(turnId, lineage);
      });
      if (governed)
        await step("manifest_begin", () =>
          manifests.begin(
            turnId,
            sandbox.protection!.paths.map((path) => path.rel),
          ),
        );
      let ended = false;
      return {
        sandbox,
        policy,
        managedStorage: true,
        typeFolders,
        ...(startupView ? { startupView } : {}),
        ...(indexOutcome ? { privateIndex: indexOutcome } : {}),
        ...(dataTree ? { dataTree } : {}),
        async end() {
          if (ended) return null;
          ended = true;
          try {
            const result = governed ? await manifests.end(turnId) : null;
            if (result) assertReconciled([result]);
            return result;
          } finally {
            await release();
          }
        },
      };
    } catch (error) {
      await release();
      throw error;
    } finally {
      releaseSlot?.release();
      watermark?.release();
    }
  }
  return {
    refresh,
    facts(origin = "interactive") {
      const policy = policyReader.load();
      return {
        policyProfile: options.profile === "strict" ? "strict" : policy.policy.profiles[origin],
        policy,
      };
    },
    async close() {
      closing = true;
      again = false;
      await current;
      const turns = [...refreshTurns];
      refreshTurns.clear();
      if (turns.length)
        await recordIndexUpdate(
          async () => {
            throw new DOMException("Pending index refresh cancelled by shutdown", "AbortError");
          },
          (receipt) => options.indexReceipt?.(receipt, turns),
        ).catch(() => {});
      await privateIndexes.close();
      await startupReleases.close();
    },
    // Exposure records commit on the write worker (#2850): a read waits for
    // every one submitted before it.
    bindSession(turnId, sessionId) {
      return options.exposures?.bind(turnId, sessionId) ?? Promise.resolve();
    },
    async exposures(sessionIds) {
      await options.exposures?.settled();
      return options.exposures?.forSessions(sessionIds) ?? [];
    },
    async unprovenHistory(sessionId) {
      await options.exposures?.settled();
      const policy = policyReader.load();
      if (!policy.policy.providers.length) return false;
      if (unsupportedProviderSelectors(policy.policy).length) return true;
      // A type selector's folders follow the current taxonomy, which this
      // check does not translate; a remembered translation may be stale, so
      // nothing proves them covered.
      if (providerTypeSelectors(policy.policy).length) return true;
      const always = options.exposures?.maskedThroughout(sessionId);
      return !always || uncoveredFolders(providerMaskedFolders(policy.policy), always).length > 0;
    },
    begin,
  };
}
