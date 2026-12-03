/**
 * `brain sync pull`: fetch origin/main and bring it into HEAD, finishing merge
 * state a previous sync left pending first (#328). The derived caches are
 * merged by key, and the stats history by day (#3243), never left for anyone
 * to resolve by hand.
 */

import { LEGACY_SIDECAR_CACHES } from "@schlessera/brain-common/internal/cache-location";
import { existsSync, readFileSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";

import { migrateSidecarCaches } from "../indexer/caches.js";
import { parseHistory, STATS_HISTORY_FILE } from "../stats-history.js";
import { classifyPostSyncDirt, DERIVED_CACHES, workingTreeDirt } from "./assess.js";
import { git, isAncestor, unmergedPaths } from "./git.js";
import {
  conclude,
  foreignReason,
  pendingState,
  rememberStash,
  type PendingKind,
} from "./merge-state.js";

/** What `brain sync pull` reports. */
export interface PullEnvelope {
  status:
    | "fetch-failed"
    | "synced"
    | "fast-forwarded"
    | "rebased"
    | "merged"
    | "conflicted"
    | "merge-failed"
    | string;
  /** Commits on each side before anything below moved HEAD. */
  localAhead: number;
  remoteAhead: number;
  conflicts: string[];
  /**
   * The line-per-record files this pull merged itself: the derived caches,
   * and the stats history when it conflicted (#3243).
   */
  mergedCaches: string[];
  /** The pending state this pull finished before it merged, if any. */
  concluded: PendingKind | null;
  reason?: string;
}

/** A cache as this clone had it: the file (null when gone) and its index entry (`ls-files -s`). */
interface CacheAside {
  file: string | null;
  index: string;
}

/**
 * Set local changes to the derived caches aside so a merge can touch them.
 * Hooks off: restoring a file fires post-checkout, whose reindex can rewrite
 * it right back.
 */
function setDerivedCachesAside(
  root: string,
): { ok: true; aside: Map<string, CacheAside> } | { ok: false; reason: string } {
  const aside = new Map<string, CacheAside>();
  const rollback = (reason: string): { ok: false; reason: string } => {
    const rollbackErrors = putDerivedCachesBack(root, aside);
    return {
      ok: false,
      reason:
        rollbackErrors.length > 0
          ? `${reason} (rollback also failed: ${rollbackErrors.join("; ")})`
          : reason,
    };
  };
  for (const file of classifyPostSyncDirt(workingTreeDirt(root)).caches) {
    const path = resolve(root, file);
    const listed = git(root, ["ls-files", "-s", "--", file]);
    if (listed.code !== 0) {
      return rollback(
        `could not inspect index entry for ${file}: ${listed.stderr || listed.stdout}`,
      );
    }
    const saved: CacheAside = {
      file: existsSync(path) ? readFileSync(path, "utf-8") : null,
      index: listed.stdout,
    };
    const inHead = git(root, ["cat-file", "-e", `HEAD:${file}`]);
    if (inHead.signal) {
      return rollback(`could not inspect HEAD:${file}: ${inHead.stderr || inHead.stdout}`);
    }
    if (inHead.code === 0) {
      const restored = git(root, [
        "-c",
        "core.hooksPath=/dev/null",
        "restore",
        "--source=HEAD",
        "--staged",
        "--worktree",
        "--",
        file,
      ]);
      if (restored.code !== 0) {
        return rollback(
          `could not set derived cache ${file} aside: ${restored.stderr || restored.stdout}`,
        );
      }
    } else {
      const removed = git(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", file]);
      if (removed.code !== 0) {
        return rollback(
          `could not unstage derived cache ${file}: ${removed.stderr || removed.stdout}`,
        );
      }
      rmSync(path, { force: true });
    }
    aside.set(file, saved);
  }
  return { ok: true, aside };
}

/** Put the caches back exactly as they were, index and file, for when no merge happened. */
function putDerivedCachesBack(root: string, aside: Map<string, CacheAside>): string[] {
  const failures: string[] = [];
  for (const [file, saved] of aside) {
    const entry = /^(\d+) ([0-9a-f]+) 0\t/.exec(saved.index);
    const updated = entry
      ? git(root, ["update-index", "--add", "--cacheinfo", `${entry[1]},${entry[2]},${file}`])
      : git(root, ["rm", "--cached", "-q", "--ignore-unmatch", "--", file]);
    if (updated.code !== 0) {
      failures.push(
        `could not restore index entry for ${file}: ${updated.stderr || updated.stdout}`,
      );
    }
    const path = resolve(root, file);
    if (saved.file === null) rmSync(path, { force: true });
    else writeFileSync(path, saved.file, "utf-8");
  }
  return failures;
}

/**
 * Union each cache's entries into one sorted file: what this clone set aside,
 * and the merge's result. A key both carry keeps its first line in sorted
 * order, the rule every sidecar reader applies, so two clones that generated
 * different text for one key settle on the same line instead of each keeping
 * its own and committing it back on every sync. For a conflicted cache
 * the result is read from the two sides' index stages, not the working file,
 * whose conflict rendering can carry the ancestor's stale lines (diff3). An
 * entry only this clone has may belong to a chunk the merge re-chunks, and the
 * reindex can recover it only from the file.
 */
function unionDerivedCaches(
  root: string,
  files: Iterable<string>,
  aside: Map<string, CacheAside>,
  conflicted: ReadonlySet<string>,
  includeHead = false,
): void {
  for (const file of files) {
    const path = resolve(root, file);
    const sources = [aside.get(file)?.file ?? ""];
    if (conflicted.has(file)) {
      for (const stage of [2, 3])
        sources.push(git(root, ["show", `:${stage}:${file}`], true).stdout);
    } else {
      // Rebase runs post-checkout. A reindexing hook may prune the fetched
      // cache before union sees the working file; the integrated commit
      // still holds it. Never read HEAD for a conflict: its ancestor's
      // entries are deliberately excluded by the two-stage merge above.
      if (includeHead) sources.push(git(root, ["show", `HEAD:${file}`], true).stdout);
      if (existsSync(path)) sources.push(readFileSync(path, "utf-8"));
    }
    const byKey = new Map<string, string>();
    const all = sources
      .join("\n")
      .split("\n")
      .filter((line) => line.trim());
    all.sort();
    for (const line of all) {
      // Only a line a reader would accept may compete for its key. A line
      // with no string value can sort first and would win, then every
      // reader rejects it and the key is lost.
      try {
        const { k, v } = JSON.parse(line) as { k?: unknown; v?: unknown };
        if (typeof k === "string" && k && typeof v === "string" && !byKey.has(k))
          byKey.set(k, line);
      } catch {
        // skip malformed line
      }
    }
    const lines = [...byKey.values()]; // already in sorted order
    writeFileSync(path, lines.length ? lines.join("\n") + "\n" : "", "utf-8");
  }
}

/**
 * Resolve a conflicted stats history from its two sides' stages (#3243), as
 * git's union driver would with the `.gitattributes` line a brain may lack:
 * every day either clone recorded, two recordings of one day resolving to
 * the later (`parseHistory`), sorted by date. Staged when resolved. A side
 * that is not a history (conflict markers, a hand edit) is left unmerged for
 * judgment, as `parseHistory` leaves it for recording.
 */
function mergeStatsHistory(root: string, unmerged: readonly string[]): boolean {
  if (!unmerged.includes(STATS_HISTORY_FILE)) return false;
  const sides = [2, 3].map((stage) => {
    const shown = git(root, ["show", `:${stage}:${STATS_HISTORY_FILE}`], true);
    return shown.code === 0 ? shown.stdout : "";
  });
  let merged;
  try {
    merged = parseHistory(sides.join("\n"));
  } catch {
    return false;
  }
  writeFileSync(
    resolve(root, STATS_HISTORY_FILE),
    merged.map((snapshot) => JSON.stringify(snapshot)).join("\n") + (merged.length ? "\n" : ""),
    "utf-8",
  );
  return git(root, ["add", "--", STATS_HISTORY_FILE]).code === 0;
}

/** What one pass of `pull` left, in the shape `pull` reports. */
interface PullPass {
  status: string;
  conflicts: string[];
  mergedCaches: string[];
  reason?: string;
}

/** The statuses that claim origin/main is in HEAD. */
const INTEGRATED = new Set(["synced", "fast-forwarded", "rebased", "merged"]);

function countCommits(root: string, range: string): number {
  return parseInt(git(root, ["rev-list", "--count", range]).stdout || "0", 10);
}

/**
 * Bring origin/main into HEAD once: synced when it is there already, else a
 * fast-forward, rebase or merge. The counts are taken afresh on each pass, because
 * concluding a pending merge can move HEAD.
 */
function mergeOriginMain(root: string, strategy: "rebase" | "merge"): PullPass {
  const localAhead = countCommits(root, "origin/main..HEAD");
  const remoteAhead = countCommits(root, "HEAD..origin/main");

  // A cache this clone's reindex rewrote blocks a merge that touches it,
  // and post-sync pushes caches, so the other clone's commit usually does.
  // Set it aside for the merge and union it back after.
  // A merge already in progress owns the caches' index stages; setting
  // them aside would erase a cache conflict before it is resolved. A
  // squash merge leaves its stages without a MERGE_HEAD.
  const alreadyMerging =
    git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0 ||
    git(root, ["ls-files", "--unmerged"]).stdout !== "";
  let aside = new Map<string, CacheAside>();
  if (remoteAhead > 0 && !alreadyMerging) {
    const setAside = setDerivedCachesAside(root);
    if (!setAside.ok) {
      return { status: "merge-failed", conflicts: [], mergedCaches: [], reason: setAside.reason };
    }
    aside = setAside.aside;
  }

  let status: string;
  let conflicts: string[] = [];
  let reason: string | undefined;
  if (remoteAhead === 0) {
    status = "synced";
  } else if (localAhead === 0) {
    status =
      git(root, ["merge", "--ff-only", "origin/main"]).code === 0
        ? "fast-forwarded"
        : "merge-failed";
  } else if (strategy === "rebase" && pendingState(root).kind === "none") {
    const before = git(root, ["rev-parse", "HEAD"]);
    // Only commits origin/main lacks are replayed. Never autostash other
    // work or update another branch, even when the user's git config asks
    // for it. A stopped rebase is never exposed to the merge resolver.
    const rebased = git(root, [
      "rebase",
      "--no-autostash",
      "--no-update-refs",
      "--no-rebase-merges",
      "origin/main",
    ]);
    if (rebased.code === 0) {
      status = "rebased";
    } else {
      const aborted = git(root, ["rebase", "--abort"]);
      const afterAbort = git(root, ["rev-parse", "HEAD"]);
      const restored =
        pendingState(root).kind === "none" &&
        before.code === 0 &&
        afterAbort.code === 0 &&
        afterAbort.stdout === before.stdout;
      const restoreFailures = putDerivedCachesBack(root, aside);
      if (!restored || restoreFailures.length > 0) {
        const parts: string[] = [];
        if (!restored) {
          parts.push(
            `could not abort rebase: ${aborted.stderr || aborted.stdout || "original HEAD or clean operation state was not restored"}`,
          );
        }
        if (restoreFailures.length > 0) parts.push(...restoreFailures);
        return {
          status: "merge-failed",
          conflicts: [],
          mergedCaches: [],
          reason: parts.join("; "),
        };
      }
      // A refusal before rebase started has nothing to abort. Restored HEAD
      // and operation state, rather than abort's exit code, establish that
      // today's merge path may run with the original cache/index bytes.
      return mergeOriginMain(root, "merge");
    }
  } else if (git(root, ["merge", "origin/main", "--no-edit"]).code === 0) {
    status = "merged";
  } else {
    // Classify on what the failed merge left in the index, not on
    // MERGE_HEAD: a squash merge (branch.main.mergeOptions) stops on
    // conflicts without one, and a merge left unfinished before this pull
    // keeps one with nothing to resolve. Unmerged paths are Phase 4's
    // work; none means git refused, which is only to report.
    conflicts = unmergedPaths(root);
    status = conflicts.length > 0 ? "conflicted" : "merge-failed";
  }

  // No merge started (git refused before touching the tree): put the
  // caches back as they were. Otherwise union them, which also resolves
  // a cache conflict, so Phase 4 never sees one.
  const merging =
    conflicts.length > 0 || git(root, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]).code === 0;
  const cacheConflicts = conflicts.filter((file) => DERIVED_CACHES.has(file));
  const hookCaches = status === "rebased" ? classifyPostSyncDirt(workingTreeDirt(root)).caches : [];
  const mergedCaches = [...new Set([...aside.keys(), ...cacheConflicts, ...hookCaches])];
  if (status === "fast-forwarded" || status === "rebased" || status === "merged" || merging) {
    unionDerivedCaches(root, mergedCaches, aside, new Set(cacheConflicts), status === "rebased");
    const historyMerged = mergeStatsHistory(root, conflicts);
    if (historyMerged) mergedCaches.push(STATS_HISTORY_FILE);
    if (cacheConflicts.length > 0 || historyMerged) {
      if (cacheConflicts.length > 0) {
        const added = git(root, ["add", "--", ...cacheConflicts]);
        if (added.code !== 0) {
          return {
            status: "merge-failed",
            conflicts,
            mergedCaches,
            reason: `could not stage merged derived caches: ${added.stderr || added.stdout}`,
          };
        }
      }
      conflicts = conflicts.filter(
        (file) => !DERIVED_CACHES.has(file) && !(historyMerged && file === STATS_HISTORY_FILE),
      );
      if (conflicts.length === 0) {
        const done = conclude(root);
        status = done.outcome === "committed" ? "merged" : "merge-failed";
        reason = done.detail;
      }
    }
  } else {
    const restoreFailures = putDerivedCachesBack(root, aside);
    if (restoreFailures.length > 0) {
      status = "merge-failed";
      reason = [reason, ...restoreFailures].filter(Boolean).join("; ");
    }
  }
  return reason === undefined
    ? { status, conflicts, mergedCaches }
    : { status, conflicts, mergedCaches, reason };
}

/**
 * `pull` after its fetch. Merge state already pending when it runs is dealt
 * with first (#328): a rebase, cherry-pick, revert or am is never touched,
 * nor is a merge or squash a sync did not start (`foreignReason`, judged
 * against origin/main as just fetched), nor one with nothing unmerged, which
 * is its owner's to commit; unmerged derived caches are unioned from their stages, as in a merge this
 * pull starts; any other unmerged path is reported for resolution before a
 * merge is tried, since git would refuse one over it. With nothing left
 * unmerged the pending state is finished by its kind (`conclude`).
 *
 * A status in INTEGRATED claims origin/main is in HEAD, and must be true. A
 * pass can leave it out (a squash merge never records it as a parent), so a
 * pass that does gets one more, and after that the pull is merge-failed.
 */
function pullOriginMain(
  root: string,
  strategy: "rebase" | "merge",
): { pass: PullPass; concluded: PendingKind | null } {
  const pending = pendingState(root);
  if (pending.kind === "blocked") {
    const reason = `a ${pending.blocker} is in progress`;
    return {
      pass: { status: "merge-failed", conflicts: [], mergedCaches: [], reason },
      concluded: null,
    };
  }

  // Not even its caches are touched: their stages are the owner's.
  if (pending.kind === "merge" || pending.kind === "squash") {
    const reason = foreignReason(root, pending.kind);
    if (reason)
      return {
        pass: { status: "merge-failed", conflicts: [], mergedCaches: [], reason },
        concluded: null,
      };
  }

  // A merge or squash with nothing unmerged is its owner's to commit (a
  // `--no-commit` merge, or a squash git stopped before committing). A merge
  // over it is refused, and a refused squash merge deletes SQUASH_MSG, which
  // turns the squash into staged work nothing tells from anyone else's.
  if ((pending.kind === "merge" || pending.kind === "squash") && pending.unmerged.length === 0) {
    const reason = `a ${pending.kind} is pending with nothing unmerged; finish it with \`brain sync conclude\``;
    return {
      pass: { status: "merge-failed", conflicts: [], mergedCaches: [], reason },
      concluded: null,
    };
  }

  const resolvedCaches = pending.unmerged.filter((file) => DERIVED_CACHES.has(file));
  let concluded: PendingKind | null = null;
  let committed = false;
  // A stash leftover resolved since it was remembered has nothing unmerged
  // and is still unstaged here.
  if (pending.unmerged.length > 0 || pending.kind === "stash") {
    unionDerivedCaches(root, resolvedCaches, new Map(), new Set(resolvedCaches));
    if (resolvedCaches.length > 0) {
      const added = git(root, ["add", "--", ...resolvedCaches]);
      if (added.code !== 0) {
        return {
          pass: {
            status: "merge-failed",
            conflicts: pending.unmerged,
            mergedCaches: [],
            reason: `could not stage merged derived caches: ${added.stderr || added.stdout}`,
          },
          concluded: null,
        };
      }
    }
    if (mergeStatsHistory(root, pending.unmerged)) resolvedCaches.push(STATS_HISTORY_FILE);
    const conflicts = pending.unmerged.filter((file) => !resolvedCaches.includes(file));
    if (conflicts.length > 0) {
      rememberStash(root, pending);
      return {
        pass: { status: "conflicted", conflicts, mergedCaches: resolvedCaches },
        concluded: null,
      };
    }
    const done = conclude(root, pending);
    if (done.outcome !== "committed" && done.outcome !== "unstaged") {
      const reason = done.detail ?? done.outcome;
      return {
        pass: { status: "merge-failed", conflicts: [], mergedCaches: resolvedCaches, reason },
        concluded: null,
      };
    }
    concluded = pending.kind;
    committed = done.outcome === "committed";
  }

  let pass = mergeOriginMain(root, strategy);
  if (INTEGRATED.has(pass.status) && !isAncestor(root, "origin/main", "HEAD")) {
    // A pass that left state pending (a squash merge git did not commit)
    // would only be refused by a second merge.
    if (pendingState(root).kind === "none") {
      const again = mergeOriginMain(root, strategy);
      pass = {
        ...again,
        mergedCaches: [...new Set([...pass.mergedCaches, ...again.mergedCaches])],
      };
    }
    if (INTEGRATED.has(pass.status) && !isAncestor(root, "origin/main", "HEAD")) {
      pass = { ...pass, status: "merge-failed", reason: "origin/main is not in HEAD" };
    }
  }
  // Nothing new to fetch, but the pull did finish a merge.
  if (committed && pass.status === "synced") pass = { ...pass, status: "merged" };
  return {
    pass: { ...pass, mergedCaches: [...new Set([...resolvedCaches, ...pass.mergedCaches])] },
    concluded,
  };
}

/**
 * An older clone still commits the generated-text caches at their root-level
 * names (#2725). When the commits a pull brought in touched one, move its
 * lines into `.brain-cache/` now, in the working tree, rather than leave it
 * for the next index run: a sync that then stops for judgment never runs its
 * post-sync index, and its working tree is what a hosted brain publishes. The
 * move is derived-cache dirt, which post-sync commits. A move that cannot run
 * leaves the file for the next index run.
 */
function moveIncomingLegacyCaches(root: string, before: string, status: string): void {
  if (status === "fetch-failed" || status === "merge-failed" || !before) return;
  const legacy = LEGACY_SIDECAR_CACHES.map((pair) => pair.legacy);
  if (!git(root, ["diff", "--name-only", before, "origin/main", "--", ...legacy]).stdout) return;
  try {
    migrateSidecarCaches(root);
  } catch {
    // The next index run moves it, or reports why it cannot.
  }
}

/** Fetch origin/main, then `pullOriginMain`. */
export function pull(root: string, strategy: "rebase" | "merge" = "rebase"): PullEnvelope {
  const fetch = git(root, ["fetch", "origin", "main"]);
  if (fetch.code !== 0) {
    return {
      status: "fetch-failed",
      localAhead: 0,
      remoteAhead: 0,
      conflicts: [],
      mergedCaches: [],
      concluded: null,
      reason: fetch.stderr || fetch.stdout,
    };
  }
  // Measured before anything below moves HEAD.
  const localAhead = countCommits(root, "origin/main..HEAD");
  const remoteAhead = countCommits(root, "HEAD..origin/main");
  const before = git(root, ["rev-parse", "HEAD"]).stdout;
  const { pass, concluded } = pullOriginMain(root, strategy);
  const { status, conflicts, mergedCaches, reason } = pass;
  moveIncomingLegacyCaches(root, before, status);
  return {
    status,
    localAhead,
    remoteAhead,
    conflicts,
    mergedCaches,
    concluded,
    ...(reason === undefined ? {} : { reason }),
  };
}
