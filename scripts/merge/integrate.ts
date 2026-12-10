/**
 * Coordination reads and the one red-main write a worker makes by hand. Merges
 * go through the server-side merge workflow (`.github/workflows/merge.yml`,
 * `scripts/merge/land.ts`), which replaced this command's client-side lease (#5259).
 *
 *   bun scripts/merge/integrate.ts lane --json          the proof-system lane decision
 *   bun scripts/merge/integrate.ts main-status [--json] the red-main record
 *   bun scripts/merge/integrate.ts declare-fix <pr>     declare a PR a fix of the open red-main record
 */
import { declareFix, type RedMainRecord } from "../red-main/red-main";
import { githubServerTime, RedMainStore } from "../red-main/red-main-store";
import { mainRunAt as mainRunOf, updateRedMain } from "./merge-gates";
import { laneRefusal, readLane as laneAt } from "../proof-system-lane";
import type { API } from "../proof-api";
import { gh } from "../lib/gh";

/** Everything `runIntegrate` takes from its surroundings; `processIntegrateIo` is the real process, tests pass fakes. */
export interface IntegrateIO {
  gh(...args: string[]): Promise<string>;
  store(): Pick<RedMainStore, "root" | "git" | "read" | "publishRedMain">;
  sleep(ms: number): Promise<unknown>;
  out(line: string): void;
  err(line: string): void;
  readLane: typeof laneAt;
}

function processIntegrateIo(): IntegrateIO {
  return {
    gh: (...args) => gh(args, { trim: true, error: (_args, _code, stderr) => stderr.trim() }),
    store: () => new RedMainStore(process.cwd()),
    sleep: (ms) => Bun.sleep(ms),
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    readLane: laneAt,
  };
}

const USAGE =
  "usage: bun scripts/merge/integrate.ts lane --json | main-status [--json] | declare-fix <pr>. Merges go through .github/workflows/merge.yml";

/** The integration command; resolves to its exit code. */
export async function runIntegrate(argv: readonly string[], io: IntegrateIO): Promise<number> {
  try {
    const [command, target, ...options] = argv;
    if (!["lane", "main-status", "declare-fix"].includes(command ?? "")) {
      throw new Error(
        ["acquire", "confirm", "merge", "renew", "release", "revoke", "inspect"].includes(
          command ?? "",
        )
          ? `integrate.ts ${command} retired with the client-side lease (#5259); merge through .github/workflows/merge.yml`
          : USAGE,
      );
    }
    const repository = await io.gh(
      "repo",
      "view",
      "--json",
      "nameWithOwner",
      "--jq",
      ".nameWithOwner",
    );
    const store = io.store();
    const remote = store
      .git(["remote", "get-url", "origin"])
      .replace(/^git@github.com:/, "https://github.com/")
      .replace(/\.git$/, "");
    if (
      !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) ||
      remote !== `https://github.com/${repository}`
    )
      throw new Error("Authenticated repository and origin differ");
    const api: API = {
      async json(path) {
        return JSON.parse(await io.gh("api", `repos/${repository}/${path}`));
      },
      async log(id) {
        return io.gh(
          "api",
          "--allow-escape-sequences",
          `repos/${repository}/actions/jobs/${id}/logs`,
        );
      },
    };
    const clock = async () =>
      githubServerTime(
        await io.gh(
          "api",
          "--include",
          "-H",
          "Cache-Control: no-cache",
          `repos/${repository}/git/ref/heads/main?integration_clock=${crypto.randomUUID()}`,
        ),
      );
    if (command === "lane") {
      if (target !== "--json" || options.length)
        throw new Error("usage: bun scripts/merge/integrate.ts lane --json");
      store.git(["fetch", "origin", "main"]);
      const decision = await io.readLane(
        store.git(["rev-parse", "FETCH_HEAD"]),
        (sha) => mainRunOf({ api }, sha),
        { cwd: store.root },
      );
      io.out(JSON.stringify({ ...decision, refusal: laneRefusal(decision) }));
    } else if (command === "main-status") {
      if ((target !== undefined && target !== "--json") || options.length)
        throw new Error("usage: bun scripts/merge/integrate.ts main-status [--json]");
      const snapshot = store.read();
      io.out(
        JSON.stringify({
          red: snapshot.redMain.open !== null,
          source: snapshot.oid,
          record: snapshot.redMain,
        }),
      );
    } else {
      if (
        !/^[1-9]\d*$/.test(target ?? "") ||
        !Number.isSafeInteger(Number(target)) ||
        options.length
      )
        throw new Error("A PR number is required");
      const live = await api.json(`pulls/${target}`);
      if (
        live.state !== "open" ||
        live.base?.ref !== "main" ||
        live.base?.repo?.full_name !== repository
      )
        throw new Error("Only an open PR against main can be declared a red-main fix");
      const record: RedMainRecord = await updateRedMain(
        store,
        clock,
        (ms) => io.sleep(ms),
        (current, now) => declareFix(current, Number(target), now),
      );
      io.out(JSON.stringify(record));
    }
    return 0;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main)
  process.exitCode = await runIntegrate(process.argv.slice(2), processIntegrateIo());
