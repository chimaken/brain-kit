/** The exec wrapper and killer an agent worker runs, checked before launch (#5256 moved it from the SDK's exec wrapper). */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/internal/backend";
import type { ExecWrapperConfig } from "@schlessera/brain-ui-sdk/server";

/**
 * The helpers a worker runs itself, as the read-only paths its view needs
 * (#1429). Each names a regular file, directly or through a symlink: binding a
 * directory would hand the worker its siblings. Checked before any relay,
 * reservation or worker is acquired; the host keeps its targets stable from
 * here through launch.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function workerExecHelpers(config: ExecWrapperConfig): string[] {
  const helpers: string[] = [];
  for (const [role, path] of [
    ["wrapper", config.wrapper],
    ["killer", config.killer],
  ] as const) {
    if (!path) continue;
    let regular = false;
    try {
      regular = isAbsolute(path) && statSync(path).isFile();
    } catch {
      /* Missing or unreadable: refused below. */
    }
    if (!regular) {
      throw new BackendRequestError(
        `The exec ${role} ${JSON.stringify(path)} must be an absolute path to a regular file an agent worker can run.`,
      );
    }
    helpers.push(path);
  }
  return helpers;
}
