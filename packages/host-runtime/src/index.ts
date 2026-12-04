/**
 * The public entry of the host runtime (#5256): the image-mask bridge tool.
 *
 * `handleRequestImageMask` lived on `@schlessera/brain-ui-sdk/server` until
 * the maintainer's ruling on #5256 (option A) moved it here with the runtime
 * it can call: a mask beside a scratch draft is checked with `git
 * check-ignore` in a sandboxed maintenance worker unless the host supplies
 * `MaintenanceHost.scratchIgnoreQuery`. Its behaviour did not change.
 *
 * @experimental Backend toolkit (#1399); may change before 1.0.
 */
export { handleRequestImageMask } from "./server/bridge-tools/mask.js";
export type { ImageMaskHandlerOptions } from "./server/bridge-tools/mask.js";

// Worker-execution and sandbox-policy helpers both shipped backends use
// (#5256): public toolkit of the host runtime, @experimental.
export {
  compileWorkerCommandPolicy,
  denyWorkerCommand,
  requestPolicyPermission,
  workerCommandPolicyNote,
  type CompiledWorkerCommandPolicy,
  type WorkerCommandPolicy,
  type WorkerCommandRule,
} from "./server/command-policy.js";
export { workerExecHelpers } from "./server/worker-exec-helpers.js";
export { workerProviderCredentials } from "./server/worker-provider-credentials.js";
export { workspaceWriteRefusal } from "./server/workspace-refusal.js";
export { RTK_WORKER_ENV } from "@schlessera/brain-ui-sdk/internal";
