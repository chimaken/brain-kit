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
