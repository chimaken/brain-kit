// Isolated process: a session whose follow-up is refused, run through the real entry (#5250).
import { mock } from "bun:test";
import * as internal from "@schlessera/brain-ui-sdk/internal";
const scratch = process.argv[2]!;
mock.module("@schlessera/brain-ui-sdk/internal", () => ({ ...internal, WORKER_SCRATCH: scratch }));
mock.module("../../src/session-resources.js", () => ({ createSessionResources: () => ({ buildToolkit() {} }) }));
mock.module("../../src/native-session-runtime.js", () => ({
  createSessionRuntime(options: any) {
    options.observeManager({ getHeader: () => ({ type: "session" }), getEntries: () => [] });
    let followed!: () => void;
    const followUp = new Promise<void>(resolve => { followed = resolve; });
    const session = {
      sessionId: options.sessionId,
      subscribe() {},
      async prompt(_text: string, promptOptions?: { streamingBehavior?: string }) {
        if (promptOptions?.streamingBehavior === "followUp") {
          followed();
          throw new Error("Odysseus follow-up refused");
        }
        // The running turn outlives the follow-up's refusal.
        await followUp;
        await Bun.sleep(20);
      },
      // A live host pipe keeps the event loop turning; file stdin ends at once, so
      // let shutdown yield a macrotask before the worker exits.
      async abort() { await Bun.sleep(50); }, dispose() {}, getSessionStats: () => ({ cost: 0 }),
    };
    return { newSession: async () => ({ session, loadedExtensions: 0 }) };
  },
}));
await import("../../src/worker-entry.js");
