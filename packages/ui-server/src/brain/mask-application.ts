/** Server-owned PNG mask application. No worker-selected binary kind or command. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { WORKSPACES_WRITE_REFUSAL } from "@schlessera/brain-common/internal/worker-areas";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  BRAIN_LOCK_KEY,
  BRAIN_MASK_MAX_BYTES,
  type BrainMaskInput,
  type BrainApplicationResult,
  type KeyedLock,
} from "@schlessera/brain-ui-sdk/server";
import {
  assertScratchMaskAsync,
  claudeMaskFilename,
  piMaskFilename,
} from "@schlessera/brain-host-runtime/internal";
import { createProtectedTargetCheck, protectedPlaces } from "./protected-target.js";
import { admitHeld, AuthorityHeld, retryHeld, type AuthorityHold } from "./authority-hold.js";
import type { AppliedEffect, TurnDataTree } from "./turn-data-tree.js";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
class MaskRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const refuse = (code: string, message: string): never => {
  throw new MaskRefusal(code, message);
};
interface Dir {
  fd: number;
  path: string;
  dev: number;
  ino: number;
}
interface File {
  at: string;
  chain: Dir[];
  hash: string | null;
  mode?: number;
  bytes?: Buffer;
}
export interface MaskBase {
  imageHash: string;
  maskHash: string | null;
}

function validatePath(path: string): void {
  const parts = path.split("/");
  if (
    path.length > 1024 ||
    parts.some((p) => !p || p === "." || p === "..") ||
    path.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(path)
  )
    refuse("invalid_target", "Use an exact repository-relative image path without traversal.");
  const folded = parts.map((p) => p.normalize("NFKC").toLowerCase());
  if (folded[0] === "context" && (folded.length === 1 || folded[1] === "policies"))
    refuse("policy_denied", "Masks cannot change policy paths, ancestors or aliases.");
  if (
    parts.some(
      (p, i) => p.startsWith(".") && !(i === 0 && p === ".brain" && parts[1] === "scratch"),
    )
  )
    refuse("invalid_target", "Masks cannot change configuration or repository metadata.");
}
function read(path: string): { hash: string | null; mode?: number; bytes?: Buffer } {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { hash: null };
    if (code === "ELOOP") return refuse("alias_denied", "A mask or image target is a symlink.");
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1)
      refuse("alias_denied", "Images and masks must be ordinary files with one link.");
    if (info.size > BRAIN_MASK_MAX_BYTES)
      refuse("payload_too_large", "Image or mask exceeds the PNG application byte cap.");
    const bytes = readFileSync(fd);
    if (bytes.length > BRAIN_MASK_MAX_BYTES)
      refuse("payload_too_large", "Image or mask exceeds the PNG application byte cap.");
    return { hash: digest(bytes), mode: info.mode & 0o7777, bytes };
  } finally {
    closeSync(fd);
  }
}
function close(file: File) {
  for (const dir of file.chain.reverse()) closeSync(dir.fd);
}
function open(root: string, path: string): File {
  validatePath(path);
  const chain: Dir[] = [];
  try {
    const parts = path.split("/");
    let visible = root;
    for (let i = 0; i < parts.length; i++) {
      const anchored = i === 0 ? root : `/proc/self/fd/${chain.at(-1)!.fd}/${parts[i - 1]}`;
      const fd = openSync(
        anchored,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      const info = fstatSync(fd);
      chain.push({ fd, path: visible, dev: info.dev, ino: info.ino });
      visible = join(visible, parts[i]!);
    }
    const at = `/proc/self/fd/${chain.at(-1)!.fd}/${parts.at(-1)}`;
    return { at, chain, ...read(at) };
  } catch (error) {
    for (const dir of chain.reverse()) closeSync(dir.fd);
    if (["ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      refuse("alias_denied", "A mask directory is redirected or is not a directory.");
    throw error;
  }
}
function verify(file: File, expected: string | null): void {
  for (const dir of file.chain) {
    const info = lstatSync(dir.path, { throwIfNoEntry: false });
    if (
      !info?.isDirectory() ||
      info.isSymbolicLink() ||
      info.dev !== dir.dev ||
      info.ino !== dir.ino
    )
      refuse("topology_changed", "The image or mask directory changed during application.");
  }
  if (read(file.at).hash !== expected)
    refuse(
      "stale_base",
      "The image or mask changed while its editor was open; no overwrite was applied.",
    );
}
type MaskBackend = "claude" | "pi";
const maskFilename = (backend: MaskBackend, path: string) =>
  (backend === "pi" ? piMaskFilename : claudeMaskFilename)(path, path);

export function readMaskBase(
  root: string,
  imagePath: string,
  backend: MaskBackend = "claude",
): MaskBase {
  root = realpathSync(root);
  if (!/\.(png|jpe?g|webp|gif|avif|heic|bmp|tiff?|svg)$/i.test(imagePath))
    refuse("invalid_target", "A mask must belong to a submitted image.");
  const image = open(root, imagePath);
  try {
    if (!image.hash) refuse("missing_image", "The submitted image does not exist.");
    const mask = open(root, maskFilename(backend, imagePath));
    try {
      verify(image, image.hash);
      verify(mask, mask.hash);
      return { imageHash: image.hash!, maskHash: mask.hash };
    } finally {
      close(mask);
    }
  } finally {
    close(image);
  }
}

export function createMaskApplication(options: {
  maintenance?: import("@schlessera/brain-host-runtime/internal").MaintenanceHost;
  root: string;
  /** Trusted host backend identity; never selected by a worker message. */
  backend?: MaskBackend;
  principalId: string;
  turnId: string;
  signal: AbortSignal;
  lock: Pick<KeyedLock, "withLock">;
  /** Immutable admitted host facts; not a browser or worker permission. */
  protectedPaths?: readonly string[];
  workspaceReadOnly?: boolean;
  /** Whether the mask may commit now; false while a `hold` is active as well as once authority is gone. */
  isAuthorized(): boolean;
  /** Holds that stop changes without revoking authority (#2853); the mask waits for them, bounded. */
  hold?: AuthorityHold;
  isAvailable(): boolean;
  record(result: BrainApplicationResult): void;
  /**
   * The turn's data tree (#2848): it receives the committed PNG and the
   * prune's removals inside the commit boundary, so the turn's next read sees
   * them (#2892).
   */
  turnTree?: Pick<TurnDataTree, "commit">;
  /** Internal race fixture only. */
  beforeCommit?(): void;
}) {
  const root = realpathSync(options.root);
  const protectedPaths = [...(options.protectedPaths ?? [])];
  const isProtected =
    options.protectedPaths || options.workspaceReadOnly
      ? createProtectedTargetCheck(root, protectedPaths, { links: "refused" })
      : undefined;
  const validateTarget = (path: string): void => {
    validatePath(path);
    if (options.workspaceReadOnly && isWithin("workspaces", path))
      refuse("policy_denied", WORKSPACES_WRITE_REFUSAL);
    if (isProtected?.(path))
      refuse(
        "policy_denied",
        "This mask target is protected by the policy admitted for this turn; no change was applied.",
      );
  };
  const authority = (principalId: string, turnId: string) => {
    if (principalId !== options.principalId || turnId !== options.turnId)
      refuse("authority_revoked", "This mask no longer has current turn authority.");
    if (!options.isAuthorized()) {
      if (options.signal.aborted) refuse("cancelled", "The mask turn was cancelled.");
      if (options.hold?.active()) throw new AuthorityHeld();
      refuse("authority_revoked", "This mask no longer has current turn authority.");
    }
    if (options.signal.aborted) refuse("cancelled", "The mask turn was cancelled.");
    if (!options.isAvailable())
      refuse("membership_denied", "This turn's membership does not permit image masks.");
  };
  return async (request: {
    principalId: string;
    turnId: string;
    input: BrainMaskInput;
    base: MaskBase;
  }): Promise<BrainApplicationResult> => {
    const changes: BrainApplicationResult["changes"] = [];
    let result: BrainApplicationResult;
    // An attempt that meets a hold has committed nothing; it runs again once the hold clears.
    // One wait bound for every hold this mask meets; outlasting it is not revocation.
    const budget: { deadline?: number } = {};
    const expired = (): never =>
      options.signal.aborted
        ? refuse("cancelled", "The mask turn was cancelled.")
        : refuse(
            "application_failed",
            "This mask stayed held by a journal observation or a scope pause past the wait bound; no change was applied.",
          );
    const afterHolds = <T>(attempt: () => T | Promise<T>) =>
      retryHeld(options.hold, options.signal, attempt, expired, budget);
    try {
      const admitted = admitHeld(
        options.hold,
        options.signal,
        () => authority(request.principalId, request.turnId),
        expired,
        budget,
      );
      if (admitted) await admitted;
      const input = { ...request.input },
        base = { ...request.base };
      if (
        Object.keys(input).some((key) => !["imagePath", "maskPath", "png"].includes(key)) ||
        typeof input.imagePath !== "string" ||
        typeof input.maskPath !== "string" ||
        !(input.png instanceof Uint8Array)
      )
        refuse("invalid_request", "Use the exact PNG mask operation.");
      if (input.png.byteLength > BRAIN_MASK_MAX_BYTES)
        refuse("payload_too_large", "Mask PNG exceeds the 8 MiB byte cap.");
      if (
        input.png.byteLength < PNG_SIGNATURE.length ||
        !Buffer.from(input.png.subarray(0, 8)).equals(PNG_SIGNATURE)
      )
        refuse("invalid_png", "The submitted mask must have the PNG signature.");
      if (input.maskPath !== maskFilename(options.backend ?? "claude", input.imagePath))
        refuse("invalid_target", "Only the mask filename for the submitted image may be applied.");
      validatePath(input.maskPath);
      // Own the bytes before lock admission; caller mutation cannot change the
      // signature, bounds or exact effect after validation.
      const png = Uint8Array.from(input.png);
      const scratch = input.maskPath.startsWith(".brain/scratch/");
      const hostedQuery = scratch && Boolean(options.maintenance?.scratchIgnoreQuery);
      // Maintenance admission precedes the application lock, just as it does
      // for index/publication. Await the read-only query without reversing that
      // order; live authority, paths and both bases are checked again below.
      if (hostedQuery) {
        validateTarget(input.maskPath);
        await assertScratchMaskAsync(
          root,
          input.maskPath,
          join(root, input.maskPath),
          options.maintenance,
          options.signal,
        );
      }
      // A hold met inside the lock releases it and waits outside (#2853).
      result = await afterHolds(() =>
        options.lock.withLock(
          BRAIN_LOCK_KEY,
          async () => {
            authority(request.principalId, request.turnId);
            validateTarget(input.maskPath);
            const current = readMaskBase(root, input.imagePath, options.backend);
            if (current.imageHash !== base.imageHash || current.maskHash !== base.maskHash)
              refuse("stale_base", "The image or mask changed while its editor was open.");
            const image = open(root, input.imagePath);
            let mask: File;
            try {
              mask = open(root, input.maskPath);
            } catch (error) {
              close(image);
              throw error;
            }
            let temp: string | undefined;
            const effects: AppliedEffect[] = [];
            try {
              if (scratch && !hostedQuery)
                await assertScratchMaskAsync(
                  root,
                  input.maskPath,
                  join(root, input.maskPath),
                  options.maintenance,
                  options.signal,
                );
              temp = `/proc/self/fd/${mask.chain.at(-1)!.fd}/.brain-mask-${crypto.randomUUID()}`;
              const fd = openSync(
                temp,
                constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
                mask.mode ?? 0o600,
              );
              try {
                if (mask.mode !== undefined) fchmodSync(fd, mask.mode);
                writeFileSync(fd, png);
                fsyncSync(fd);
              } finally {
                closeSync(fd);
              }
              options.beforeCommit?.();
              authority(request.principalId, request.turnId);
              validateTarget(input.maskPath);
              verify(image, base.imageHash);
              verify(mask, base.maskHash);
              renameSync(temp, mask.at);
              temp = undefined;
              changes.push({ path: input.maskPath, contentHash: digest(png) });
              effects.push({ path: input.maskPath, content: png, base: mask.bytes ?? null });
              fsyncSync(mask.chain.at(-1)!.fd);
              let pruneError: string | undefined;
              if (scratch) {
                try {
                  const core = await import("@schlessera/brain/internal");
                  authority(request.principalId, request.turnId);
                  // The existing deterministic policy executes here, under the
                  // same lock/authority. Its actual removals join the history.
                  // The mask this operation just wrote is protected from its
                  // own cleanup (#1691); later passes apply the usual policy.
                  // Prune retains what protection covers now, where links lead included (#2876).
                  const pruned = core.pruneScratch(root, Date.now(), {
                    pinnedPaths: new Set([input.maskPath]),
                    protectedPaths:
                      options.protectedPaths || options.workspaceReadOnly
                        ? protectedPlaces(root, protectedPaths, options.workspaceReadOnly)
                        : protectedPaths,
                  });
                  for (const removal of pruned.removed) {
                    changes.push({ path: removal.path, contentHash: null });
                    effects.push({ path: removal.path, content: null, base: null });
                  }
                  if (pruned.failed.length) pruneError = "Some scratch files could not be pruned.";
                } catch (error) {
                  pruneError = error instanceof Error ? error.message : String(error);
                }
              }
              return {
                ok: true,
                message: "Applied the PNG mask.",
                changes,
                outcome: { maskPath: input.maskPath, ...(pruneError ? { pruneError } : {}) },
              };
            } finally {
              // Partial failures included: the tree follows exactly what committed.
              options.turnTree?.commit(effects);
              if (temp) unlinkSync(temp);
              close(image);
              close(mask);
            }
          },
          { signal: options.signal },
        ),
      );
    } catch (error) {
      result = {
        ok: false,
        code:
          error instanceof MaskRefusal
            ? error.code
            : options.signal.aborted
              ? "cancelled"
              : "application_failed",
        message: error instanceof Error ? error.message : String(error),
        changes,
      };
    }
    options.record(result);
    return result;
  };
}
