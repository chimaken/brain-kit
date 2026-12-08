/** Mock only the host probe for hand-driven SDK streams; native proof never imports this. */
import { afterEach, beforeEach, spyOn } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as context from "../../src/prompt-context.js";
import * as shape from "../../src/session-request-shape.js";
import { sessionPromptContext } from "@schlessera/brain-ui-sdk/server";
import * as workerRtk from "../../../host-runtime/src/server/worker-rtk.js";
import { rtkRewriteCommand } from "../../../ui-sdk/src/server/rtk.js";
import { workerHostBoundary } from "@schlessera/brain-host-runtime/internal";
const retainSelection = shape.retainSessionRequestShape;
const ownedPromptContext = context.claudePromptContext;
export function mockWorkerHostForSdkStream() {
  let probe: ReturnType<typeof spyOn>;
  let root: string;
  let rewrite: ReturnType<typeof spyOn>;
  let selection: ReturnType<typeof spyOn>;
  let prompt: ReturnType<typeof spyOn>, acknowledgement: ReturnType<typeof spyOn>;
  beforeEach(() => {
    probe = spyOn(workerHostBoundary, "probe").mockReturnValue({ ok: true });
    // Permission-only streams never spawn a worker. Their explicit fake oracle
    // tests rewrite/permission composition; worker-rtk.test supplies native proof.
    rewrite = spyOn(workerRtk, "rewriteWorkerRtk").mockImplementation((_worker, command) =>
      rtkRewriteCommand(command, { PATH: process.env.PATH }),
    );
    root = mkdtempSync(join(tmpdir(), "claude-sdk-context-"));
    const brain = join(root, "ithaca");
    mkdirSync(brain);
    // Hand-driven SDK streams have no native transcript or real /brain directory.
    // Keep their newly persistent host context in this test's own storage.
    prompt = spyOn(context, "claudePromptContext").mockImplementation(
      (_brain, id, _env, existing = false) => {
        const saved = sessionPromptContext(join(root, "host"), brain, id);
        // The caller explicitly identifies a resume. Hand-driven SDK streams
        // have synthetic native sessions, regardless of how their IDs look.
        if (existing && saved.append() === undefined)
          saved.retainAppend("Odysseus retains the fixture session brief.");
        return ownedPromptContext(brain, id, { CLAUDE_CONFIG_DIR: join(root, "host") }, existing);
      },
    );
    acknowledgement = spyOn(context, "acknowledgeClaudeContext").mockImplementation(() => {});
    // Match the existing fake brain/config context while exercising the real
    // selection reader and writer; permission-only streams have no /brain.
    selection = spyOn(shape, "retainSessionRequestShape").mockImplementation(
      (_brain, id, resumed, candidate, legacy, _env, toolSearch) =>
        retainSelection(
          brain,
          id,
          resumed,
          candidate,
          legacy,
          { CLAUDE_CONFIG_DIR: join(root, "host") },
          toolSearch,
        ),
    );
  });
  afterEach(() => {
    selection.mockRestore();
    prompt.mockRestore();
    acknowledgement.mockRestore();
    probe.mockRestore();
    rewrite.mockRestore();
    rmSync(root, { recursive: true, force: true });
  });
}
