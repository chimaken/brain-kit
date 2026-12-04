// Isolated process: replace inference/session collaborators, run the real entry.
import { mock } from "bun:test";
import * as internal from "@schlessera/brain-host-runtime/internal";
const scratch = process.argv[2]!;
const queued = process.argv[3] === "queued";
mock.module("@schlessera/brain-host-runtime/internal", () => ({ ...internal, WORKER_SCRATCH: scratch }));
mock.module("../../src/session-resources.js", () => ({ createSessionResources: () => ({ buildToolkit() {} }) }));
mock.module("../../src/native-session-runtime.js", () => ({
  createSessionRuntime(options: any) {
    let listener: (event: any) => void;
    options.observeManager({ getHeader: () => ({ type: "session" }),
      getEntries: () => [{ text: "x".repeat(PI_PIPE_MAX_BYTES) }] });
    const session = {
      sessionId: options.sessionId,
      subscribe(fn: typeof listener) { listener = fn; },
      async prompt() {
        listener(queued ? { type: "tool_execution_end", toolCallId: "odysseus", toolName: "read_file",
          result: { content: [] }, isError: false } : { type: "entry_appended" });
      },
      async abort() {}, dispose() {}, getSessionStats: () => ({ cost: 0 }),
    };
    // A count no real worker reaches: the ready frame must carry the runtime's own (#2874).
    return { newSession: async () => ({ session, loadedExtensions: 3 }) };
  },
}));
// The redirect must reach the entry's state path, or the probe would share the host's /tmp state.
// Loaded after the mocks: a static import would fix the state path before the redirect.
const { PI_PIPE_MAX_BYTES, PI_WORKER_STATE } = await import("../../src/worker-protocol.js");
if (!PI_WORKER_STATE.startsWith(`${scratch}/`)) throw new Error(`PI_WORKER_STATE_NOT_REDIRECTED: ${PI_WORKER_STATE}`);
await import("../../src/worker-entry.js");
