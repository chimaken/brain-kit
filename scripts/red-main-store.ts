/**
 * The repository-level red-main record's shared Git state (#2942): one commit
 * holding `red-main.json` on `refs/heads/brain-red-main`, updated by a
 * compare-and-swap push parented by the inspected commit, never a branch lock.
 * It replaced the integration reservation's store when the client-side lease
 * retired (#5259): merges serialize in the merge workflow's queue instead.
 */
import { git as runGit } from "./lib/git";
import { emptyRedMain, parseRedMain, RED_MAIN_FILE, type RedMainRecord } from "./red-main";

export const RED_MAIN_REF = "refs/heads/brain-red-main";
/** One PR candidate: its repository URL, number, exact head and the exact base it merges onto. */
export interface Candidate {
  repository: string;
  pr: number;
  head: string;
  base: string;
}
export const sameCandidate = (a: Candidate, b: Candidate): boolean =>
  a.repository === b.repository && a.pr === b.pr && a.head === b.head && a.base === b.base;
/** The record and the commit that holds it, or null before the first write. */
export interface Snapshot {
  oid: string | null;
  redMain: RedMainRecord;
}
const hash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);

/** A fresh, uncached GitHub server time from a raw `gh api --include` response; no local-clock fallback. */
export function githubServerTime(response: string): number {
  const headers = response.split(/\r?\n\r?\n/, 1)[0]!;
  const dates = [...headers.matchAll(/^date:\s*(.+)$/gim)];
  const age = /^age:\s*(\d+)/im.exec(headers);
  const now = dates.length === 1 ? Date.parse(dates[0]![1]!.trim()) : NaN;
  if (!/^HTTP\/\S+\s+200\b/.test(headers) || !Number.isFinite(now) || (age && Number(age[1]) > 0))
    throw new Error("Fresh authoritative GitHub server clock unavailable");
  return now;
}

/** A red-main commit holds exactly the record; anything else fails closed. */
export function redMainFile(tree: string, show: (name: string) => string): RedMainRecord {
  const lines = tree.split("\n").filter(Boolean);
  if (
    lines.length !== 1 ||
    !new RegExp(`^100644 blob [a-f0-9]{40}\\t${RED_MAIN_FILE.replace(".", "\\.")}$`).test(lines[0]!)
  )
    throw new Error("Unknown red-main record tree");
  return parseRedMain(show(RED_MAIN_FILE));
}

/** Every published commit has the inspected remote commit as its parent. */
export class RedMainStore {
  constructor(
    readonly root: string,
    readonly remote = "origin",
    readonly ref = RED_MAIN_REF,
  ) {}
  git(args: string[], input?: string): string {
    return runGit(this.root, args, {
      input,
      trim: true,
      env: {
        GIT_AUTHOR_NAME: "brain-kit coordination",
        GIT_AUTHOR_EMAIL: "coordination@example.invalid",
        GIT_COMMITTER_NAME: "brain-kit coordination",
        GIT_COMMITTER_EMAIL: "coordination@example.invalid",
      },
      error: (_args, _code, stderr) => stderr,
    });
  }
  remoteOid(): string | null {
    const output = this.git(["ls-remote", "--refs", this.remote, this.ref]);
    if (!output) return null;
    const [oid, listed, ...extra] = output.split(/\s+/);
    if (!hash(oid) || listed !== this.ref || extra.length)
      throw new Error("Invalid remote red-main ref");
    return oid;
  }
  read(): Snapshot {
    const oid = this.remoteOid();
    if (!oid) return { oid, redMain: emptyRedMain() };
    this.git(["fetch", "--no-tags", this.remote, oid]);
    return {
      oid,
      redMain: redMainFile(this.git(["ls-tree", oid]), (name) =>
        this.git(["show", `${oid}:${name}`]),
      ),
    };
  }
  /** A compare-and-swap commit of the record alone, parented by the inspected one; false when another write won. */
  publishRedMain(snapshot: Pick<Snapshot, "oid">, record: RedMainRecord): boolean {
    const blob = this.git(
      ["hash-object", "-w", "--stdin"],
      JSON.stringify(parseRedMain(JSON.stringify(record))) + "\n",
    );
    const tree = this.git(["mktree"], `100644 blob ${blob}\t${RED_MAIN_FILE}\n`);
    const oid = this.git([
      "commit-tree",
      tree,
      ...(snapshot.oid ? ["-p", snapshot.oid] : []),
      "-m",
      `red-main: ${record.last?.action ?? "state"}`,
    ]);
    try {
      this.git([
        "push",
        "--porcelain",
        `--force-with-lease=${this.ref}:${snapshot.oid ?? ""}`,
        this.remote,
        `${oid}:${this.ref}`,
      ]);
      return true;
    } catch (error) {
      if (this.remoteOid() !== snapshot.oid) return false;
      throw error;
    }
  }
}
