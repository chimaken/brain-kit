/**
 * The runner keeps idle sessions' native file observations in memory only up
 * to a bound (#5263). Past it, the least recently used idle session whose
 * observations are durably retained is forgotten, and its next turn restores
 * them; the most recent sessions keep their in-memory copy.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeFileVersions } from "@schlessera/brain-host-runtime/internal";
import { createClaudeBackend } from "../src/backend.js";
import { IDLE_FILE_VERSIONS } from "../src/turn-runner.js";
import { transcriptPaths } from "../src/transcript-archive.js";
import { mockWorkerHostForSdkStream } from "./helpers/worker-host.js";

mockWorkerHostForSdkStream();

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-observation-bound-"));
  const brain = join(root, "brain");
  mkdirSync(brain);
  const env = { CLAUDE_CONFIG_DIR: join(root, "config") };
  let next = "";
  const backend = createClaudeBackend({
    brainPath: brain,
    profiles: [
      { id: "voyage", label: "Voyage", billing: "api", requiredEnvKeys: [], buildEnv: () => env },
    ],
    listSessionsFn: async () => [],
    log: () => {},
    queryFn: (() =>
      (async function* () {
        yield { type: "system", subtype: "init", session_id: next };
        yield {
          type: "result",
          subtype: "success",
          session_id: next,
          is_error: false,
          duration_ms: 1,
          duration_api_ms: 0,
          num_turns: 1,
          result: "",
          total_cost_usd: 0,
          usage: {},
          modelUsage: {},
        };
      })()) as never,
  });
  const turn = (sessionId: string, resume: boolean) => {
    next = sessionId;
    return backend.startTurn({
      ...(resume ? { sessionId } : {}),
      prompt: "Sail on",
      signal: new AbortController().signal,
      bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
    } as never);
  };
  const storage = join(transcriptPaths(brain, env).archive, "native-observations");
  return { root, storage, turn, close: () => rmSync(root, { recursive: true, force: true }) };
}
const island = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

test("idle sessions past the bound are forgotten and restored by their next turn; recent ones stay in memory", async () => {
  const f = fixture();
  const restore = spyOn(NativeFileVersions, "restore");
  const sessions = IDLE_FILE_VERSIONS + 8;
  try {
    for (let i = 0; i < sessions; i++) await f.turn(island(i), false);
    // One more turn, so every session above is idle when its cleanup runs.
    await f.turn(island(sessions), false);
    expect(restore, "NEW_SESSIONS_NEVER_RESTORE").toHaveBeenCalledTimes(0);
    for (let i = sessions - 4; i < sessions; i++) await f.turn(island(i), true);
    expect(restore, "RECENT_IDLE_SESSIONS_STAY_IN_MEMORY").toHaveBeenCalledTimes(0);
    for (let i = 0; i < 8; i++) await f.turn(island(i), true);
    expect(restore, "LEAST_RECENTLY_USED_IDLE_SESSIONS_WERE_FORGOTTEN").toHaveBeenCalledTimes(8);
  } finally {
    restore.mockRestore();
    f.close();
  }
});

test("an idle session whose observations exist only in memory is never forgotten", async () => {
  const f = fixture();
  const restore = spyOn(NativeFileVersions, "restore");
  try {
    // Host observation storage is an alias for the first sessions: their saves fail.
    const peer = `${f.storage}-peer`;
    mkdirSync(peer, { recursive: true });
    mkdirSync(join(f.storage, ".."), { recursive: true });
    symlinkSync(peer, f.storage);
    for (let i = 0; i < 4; i++) await f.turn(island(i), false);
    rmSync(f.storage);
    rmSync(peer, { recursive: true });
    for (let i = 4; i < IDLE_FILE_VERSIONS + 12; i++) await f.turn(island(i), false);
    await f.turn(island(IDLE_FILE_VERSIONS + 12), false);
    for (let i = 0; i < 4; i++) await f.turn(island(i), true);
    expect(restore, "UNRETAINED_OBSERVATIONS_ARE_NEVER_FORGOTTEN").toHaveBeenCalledTimes(0);
  } finally {
    restore.mockRestore();
    f.close();
  }
});
