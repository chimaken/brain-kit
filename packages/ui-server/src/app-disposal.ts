/**
 * The application's one disposal order (#2514). Each boot resource registers
 * its disposer once, where it is created; a failed start and `close()` run
 * the same registrations in this order, skipping whatever boot never reached.
 *
 * The phases: refuse new work and cancel turn work before joining the HTTP
 * handlers that may wait for its locks; drain HTTP, turns and every admitted
 * owner before the stores they use close; close the journal, then the native
 * leases before host execution, and the shared SQLite writer before its
 * reader, last.
 */
const APP_DISPOSAL_ORDER = [
  // Synchronous signals, back to back before the first await.
  "closing",
  "cancellation",
  "request-bodies",
  // Cancel turn work, then the owners an HTTP handler may be waiting on.
  "turns",
  "storage-sampling",
  "storage-removal",
  "storage-maintenance",
  "inbox",
  "requests",
  "host",
  "dialogue",
  "turn-tasks",
  // Users of turns and of the policy writer, once turns have ended.
  "web-tools",
  "sync-policy-reviews",
  "apify-edits",
  "google-policy-edits",
  "trust-settings",
  "compute",
  "subscription",
  "intake",
  "storage",
  "storage-history-flush",
  "storage-history",
  "scratch-prune",
  "scratch-pins",
  "code-history",
  "reverts",
  // An index flush hands its causing turns to the keyed refresh.
  "index-batch",
  "keyed-reindex",
  "governed-turns",
  "journal",
  "reference-worktrees",
  "reference-sources",
  "apify",
  // The native lease closes before host execution and the database.
  "native-leases",
  "ephemeral-state",
  "execution-gate",
  "activity",
  "attachment-sweep",
  "host-execution",
  "unqualified-log",
  // Consumers have drained; the shared write connection closes before its reader.
  "google-tools",
  "google-startup",
  "writer",
  "db",
  "owner-continuity",
  // The Google masks (#4206) close once no worker can still see under them.
  "google-masks",
  "grace",
] as const;

type AppDisposalStep = (typeof APP_DISPOSAL_ORDER)[number];

const SYNCHRONOUS: ReadonlySet<AppDisposalStep> = new Set<AppDisposalStep>([
  "closing",
  "cancellation",
  "request-bodies",
]);

interface AppDisposal {
  /** Register a step's disposer; each step is owned once. */
  own(step: AppDisposalStep, dispose: () => unknown): void;
  /**
   * Run every registered step once, in {@link APP_DISPOSAL_ORDER}. A failing
   * step does not stop later ones; the distinct failures are returned.
   */
  dispose(): Promise<unknown[]>;
}

export function createAppDisposal(): AppDisposal {
  const steps = new Map<AppDisposalStep, () => unknown>();
  return {
    own(step, dispose) {
      if (steps.has(step))
        throw new Error(`The application disposal step ${step} is already owned.`);
      steps.set(step, dispose);
    },
    async dispose() {
      const owned = new Map(steps);
      steps.clear();
      const failures: unknown[] = [];
      const failed = (error: unknown) => {
        if (!failures.includes(error)) failures.push(error);
      };
      const attempt = async (run: () => unknown) => {
        try {
          await run();
        } catch (error) {
          failed(error);
        }
      };
      for (const step of APP_DISPOSAL_ORDER) {
        const run = owned.get(step);
        if (!run) continue;
        if (SYNCHRONOUS.has(step)) {
          try {
            run();
          } catch (error) {
            failed(error);
          }
        } else await attempt(run);
      }
      return failures;
    },
  };
}
