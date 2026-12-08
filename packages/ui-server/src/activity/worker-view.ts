/**
 * Single host resolver for what a worker sees at a path (G1, G2, G3).
 *
 * Only a worker backed by an immutable startup checkpoint (`strict` or
 * `restricted`) has a stable view; a `governed` worker sees the live brain,
 * which can change between a search and its record, so it never gets a
 * resolver. Every path the resolver cannot answer — missing or unverified
 * `cwd`, symlinks, `/tmp`, live host binds, `readPaths`, mutable indexes or
 * errors — stays `"unknown"`.
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import {
  envMaskedPaths,
  HOST_MASKS,
  PROVIDER_CACHE_DIR,
  PROVIDER_CACHE_FILES,
} from "@schlessera/brain-host-runtime/internal";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, posix } from "node:path";

const INDEX_DIR = ".brain-index";
const HOST_FILE_MASKS = ["/etc/environment"] as const;
const RESTRICTED_SYSTEM_ROOTS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/etc",
  "/run",
] as const;

export interface WorkerStableView {
  /** Only strict or restricted workers run against an immutable checkpoint (G2). */
  readonly profile: "strict" | "restricted";
  /** Brain path as mounted inside the worker. */
  readonly brainPath: string;
  /** Immutable host directory bound at `brainPath` (`startupView.root`). */
  readonly checkpointRoot: string;
  /** Provider masks applied over the brain mount (`sandbox.providerMasks`). */
  readonly providerMasks?: {
    readonly folders: readonly string[];
    readonly visible?: readonly string[];
    readonly index?: string;
    readonly indexWritable?: boolean;
  };
  /** True when the host may mutate `providerMasks.index` during the turn (G2). */
  readonly indexMutable?: boolean;
  /** Explicit host paths masked with empty ro-tmpfs or `/dev/null`. */
  readonly maskPaths?: readonly string[];
  /** Explicit host paths bound read-only back into the worker. */
  readonly readPaths?: readonly string[];
  /** Hide `.git` inside the brain (always true for `restricted` or when `providerMasks.index` is set). */
  readonly hideGit?: boolean;
}

export type WorkerPathResolution =
  | { readonly kind: "file"; readonly workerPath: string; readonly hostPath: string }
  | { readonly kind: "directory"; readonly workerPath: string; readonly hostPath?: string }
  | { readonly kind: "absent" }
  | { readonly kind: "other" }
  | { readonly kind: "unknown" };

export interface WorkerViewResolver {
  readonly brain: string;
  readonly checkpointRoot: string;
  resolve(path: string, cwd?: string): WorkerPathResolution;
}

function invalidRelative(rel: string): boolean {
  return (
    !rel ||
    rel.startsWith("/") ||
    rel.includes("\\") ||
    /[\u0000-\u001f\u007f]/u.test(rel) ||
    rel.split("/").some((part) => !part || part === "." || part === "..")
  );
}

function safeLstat(
  hostPath: string,
): { ok: true; info: ReturnType<typeof lstatSync> | undefined } | { ok: false } {
  try {
    return { ok: true, info: lstatSync(hostPath, { throwIfNoEntry: false }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: true, info: undefined };
    return { ok: false };
  }
}

function lstatNode(hostPath: string, workerPath: string): WorkerPathResolution {
  const probed = safeLstat(hostPath);
  if (!probed.ok) return { kind: "unknown" };
  const info = probed.info;
  if (!info) return { kind: "absent" };
  if (info.isSymbolicLink()) return { kind: "unknown" };
  if (info.isDirectory()) return { kind: "directory", workerPath, hostPath };
  if (info.isFile()) return { kind: "file", workerPath, hostPath };
  return { kind: "unknown" };
}

interface VisibleAllowlist {
  readonly paths: readonly string[];
  readonly ancestors: ReadonlySet<string>;
}

function resolveVisibleAllowlist(
  checkpointRoot: string,
  visible: readonly string[],
  hasPrivateIndex: boolean,
): VisibleAllowlist | null {
  const paths: string[] = [];
  const ancestors = new Set<string>();
  const addAncestors = (rel: string) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) ancestors.add(parts.slice(0, i).join("/"));
  };
  for (const raw of new Set(visible)) {
    const rel = raw.replace(/\/+$/, "");
    if (
      invalidRelative(rel) ||
      isWithin(INDEX_DIR, rel) ||
      rel === ".git" ||
      rel.startsWith(".git/")
    )
      return null;
    const segments = rel.split("/");
    let info: ReturnType<typeof lstatSync> | undefined;
    for (let end = 1; end <= segments.length; end++) {
      try {
        info = lstatSync(join(checkpointRoot, ...segments.slice(0, end)), {
          throwIfNoEntry: false,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOTDIR") return null;
        info = undefined;
      }
      if (!info) break;
      if (info.isSymbolicLink()) return null;
    }
    if (!info) continue;
    if (info.isFile() && info.nlink !== 1) return null;
    if (!info.isFile() && !info.isDirectory()) return null;
    paths.push(rel);
    addAncestors(rel);
  }
  if (hasPrivateIndex) addAncestors(INDEX_DIR);
  return { paths, ancestors };
}

/** Build the single host view resolver for an immutable worker checkpoint, or undefined when unstable/invalid. */
export function createWorkerViewResolver(view: WorkerStableView): WorkerViewResolver | undefined {
  if (view.profile !== "strict" && view.profile !== "restricted") return undefined;
  if (
    !view.brainPath ||
    !isAbsolute(view.brainPath) ||
    view.brainPath.includes("\0") ||
    !view.checkpointRoot ||
    !isAbsolute(view.checkpointRoot) ||
    view.checkpointRoot.includes("\0")
  )
    return undefined;

  let checkpointRoot: string;
  try {
    const normalizedCheckpoint = normalize(view.checkpointRoot).replace(/\/+$/, "") || "/";
    const realCheckpoint = realpathSync(normalizedCheckpoint);
    const info = lstatSync(realCheckpoint);
    if (!info.isDirectory() || info.isSymbolicLink() || realCheckpoint !== normalizedCheckpoint)
      return undefined;
    checkpointRoot = realCheckpoint;
  } catch {
    return undefined;
  }

  let brain = posix.normalize(view.brainPath).replace(/\/+$/, "") || "/";
  try {
    brain = realpathSync(brain).replace(/\/+$/, "") || "/";
  } catch {
    /* Allow logical brain paths in unit fixtures where only checkpointRoot exists on host. */
  }

  const providerMasks = view.providerMasks;
  const maskedFolders: string[] = [];
  for (const raw of new Set(providerMasks?.folders ?? [])) {
    const rel = raw.replace(/\/+$/, "");
    if (
      invalidRelative(rel) ||
      isWithin(INDEX_DIR, rel) ||
      rel === ".git" ||
      rel.startsWith(".git/")
    )
      return undefined;
    maskedFolders.push(rel);
  }

  const hasPrivateIndex = Boolean(providerMasks?.index);
  let privateIndex: string | undefined;
  let indexUncertain = false;
  if (providerMasks?.index) {
    try {
      const candidate = normalize(providerMasks.index).replace(/\/+$/, "") || "/";
      const info = lstatSync(candidate, { throwIfNoEntry: false });
      if (
        !isAbsolute(candidate) ||
        !info?.isDirectory() ||
        info.isSymbolicLink() ||
        realpathSync(candidate) !== candidate ||
        isWithin(brain, candidate) ||
        isWithin(candidate, brain)
      )
        indexUncertain = true;
      else privateIndex = candidate;
    } catch {
      indexUncertain = true;
    }
  }
  const indexIsMutable = Boolean(providerMasks?.indexWritable || view.indexMutable);
  const gitHidden = view.profile === "restricted" || hasPrivateIndex || Boolean(view.hideGit);
  const cacheHidden = hasPrivateIndex;
  const legacyCachesMasked = Boolean(providerMasks);

  let visibleAllowlist: VisibleAllowlist | undefined;
  if (providerMasks?.visible !== undefined) {
    const resolved = resolveVisibleAllowlist(
      checkpointRoot,
      providerMasks.visible,
      hasPrivateIndex,
    );
    if (!resolved) return undefined;
    visibleAllowlist = resolved;
  }

  const envMasks: Array<{ rel: string; kind: "directory" | "file" }> = [];
  let envMasksUncertain = false;
  try {
    const brainStat = safeLstat(brain);
    const envBase = brainStat.ok && brainStat.info?.isDirectory() ? brain : checkpointRoot;
    for (const rel of envMaskedPaths(checkpointRoot, envBase)) {
      const info = lstatSync(join(checkpointRoot, rel), { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isSymbolicLink()) {
        // Symlink `.env*` entries are already rejected by lstatNode, and their targets are masked.
        envMasks.push({ rel, kind: "file" });
      } else {
        envMasks.push({ rel, kind: info.isDirectory() ? "directory" : "file" });
      }
    }
  } catch {
    envMasksUncertain = true;
  }

  const maskDirPaths: string[] = [];
  const maskFilePaths: string[] = view.profile === "strict" ? [...HOST_FILE_MASKS] : [];
  for (const requested of view.maskPaths ?? []) {
    if (!isAbsolute(requested) || requested.includes("\0")) return undefined;
    const norm = posix.normalize(requested).replace(/\/+$/, "") || "/";
    try {
      // `worker-launcher.ts` masks only canonical `realpathSync` targets, never uncanonicalized symlink aliases.
      const real = realpathSync(norm).replace(/\/+$/, "") || "/";
      const info = statSync(real);
      if (info.isDirectory()) maskDirPaths.push(real);
      else if (info.isFile()) maskFilePaths.push(real);
    } catch {
      /* Missing host mask paths are skipped by worker-launcher. */
    }
  }

  const hasExplicitReadPaths = view.readPaths !== undefined;
  const knownReadPaths: string[] = [];
  for (const requested of view.readPaths ?? []) {
    if (!isAbsolute(requested) || requested.includes("\0")) return undefined;
    const norm = posix.normalize(requested).replace(/\/+$/, "") || "/";
    knownReadPaths.push(norm);
    try {
      const real = realpathSync(norm).replace(/\/+$/, "") || "/";
      if (real !== norm) knownReadPaths.push(real);
    } catch {
      /* Missing readPaths stay normalized so callers cannot falsely mark them absent. */
    }
  }
  // `maintenanceMounts` (with `network: true` for strict workers) binds back a
  // symlinked `/etc/resolv.conf` regular file (e.g. under `/run/systemd/resolve`).
  if (view.profile === "strict") {
    try {
      if (lstatSync("/etc/resolv.conf").isSymbolicLink() && statSync("/etc/resolv.conf").isFile()) {
        const resolvReal = realpathSync("/etc/resolv.conf").replace(/\/+$/, "") || "/";
        if (!knownReadPaths.includes(resolvReal)) knownReadPaths.push(resolvReal);
      }
    } catch {
      /* No symlinked resolver configuration: nothing extra bound back. */
    }
  }

  function inspectBrainOrAncestor(absPath: string): WorkerPathResolution | null {
    // Region 1: Inside or equal to the mounted brain checkpoint.
    if (isWithin(brain, absPath)) {
      const rel = absPath === brain ? "" : absPath.slice(brain.length + 1);
      if (rel === "") {
        return {
          kind: "directory",
          workerPath: brain,
          ...(visibleAllowlist ? {} : { hostPath: checkpointRoot }),
        };
      }
      if (hasPrivateIndex && isWithin(INDEX_DIR, rel)) {
        if (indexUncertain) return { kind: "unknown" };
        if (rel === INDEX_DIR) {
          return {
            kind: "directory",
            workerPath: absPath,
            ...(indexIsMutable ? {} : { hostPath: privateIndex }),
          };
        }
        if (indexIsMutable) return { kind: "unknown" };
        return lstatNode(join(privateIndex!, rel.slice(INDEX_DIR.length + 1)), absPath);
      }
      if (cacheHidden && isWithin(PROVIDER_CACHE_DIR, rel)) {
        const probed = safeLstat(join(checkpointRoot, PROVIDER_CACHE_DIR));
        if (!probed.ok) return { kind: "unknown" };
        if (!probed.info) return { kind: "absent" };
        if (probed.info.isSymbolicLink() || !probed.info.isDirectory()) return { kind: "unknown" };
        return rel === PROVIDER_CACHE_DIR
          ? { kind: "directory", workerPath: absPath }
          : { kind: "absent" };
      }
      if (gitHidden && isWithin(".git", rel)) {
        const probed = safeLstat(join(checkpointRoot, ".git"));
        if (!probed.ok) return { kind: "unknown" };
        if (!probed.info) return { kind: "absent" };
        if (probed.info.isSymbolicLink()) return { kind: "unknown" };
        if (probed.info.isDirectory())
          return rel === ".git" ? { kind: "directory", workerPath: absPath } : { kind: "absent" };
        if (probed.info.isFile()) return rel === ".git" ? { kind: "other" } : { kind: "absent" };
        return { kind: "unknown" };
      }
      for (const folder of maskedFolders) {
        if (isWithin(folder, rel)) {
          const probed = safeLstat(join(checkpointRoot, folder));
          if (!probed.ok) return { kind: "unknown" };
          if (!probed.info) return { kind: "absent" };
          if (probed.info.isSymbolicLink() || !probed.info.isDirectory())
            return { kind: "unknown" };
          return rel === folder ? { kind: "directory", workerPath: absPath } : { kind: "absent" };
        }
      }
      if (legacyCachesMasked) {
        for (const name of PROVIDER_CACHE_FILES) {
          if (isWithin(name, rel)) {
            const probed = safeLstat(join(checkpointRoot, name));
            if (!probed.ok) return { kind: "unknown" };
            if (!probed.info) return { kind: "absent" };
            if (probed.info.isSymbolicLink() || !probed.info.isFile()) return { kind: "unknown" };
            return rel === name ? { kind: "other" } : { kind: "absent" };
          }
        }
      }
      if (envMasksUncertain) return { kind: "unknown" };
      for (const mask of envMasks) {
        if (isWithin(mask.rel, rel)) {
          if (mask.kind === "directory")
            return rel === mask.rel
              ? { kind: "directory", workerPath: absPath }
              : { kind: "absent" };
          return rel === mask.rel ? { kind: "other" } : { kind: "absent" };
        }
      }
      if (visibleAllowlist) {
        if (visibleAllowlist.paths.some((entry) => isWithin(entry, rel)))
          return lstatNode(join(checkpointRoot, rel), absPath);
        if (visibleAllowlist.ancestors.has(rel)) return { kind: "directory", workerPath: absPath };
        return { kind: "absent" };
      }
      return lstatNode(join(checkpointRoot, rel), absPath);
    }

    // Region 2: Strict ancestor directory of the mounted brain.
    if (absPath === "/" || isWithin(absPath, brain, { includeRoot: false }))
      return { kind: "directory", workerPath: absPath };
    return null;
  }

  /**
   * Region 3 (outside the immutable brain checkpoint and its strict ancestors) is
   * live host state (G2): it never certifies a regular file or directory, never
   * folds `..` segments, and only rules out paths provably masked or unmounted.
   */
  function inspectOutsideBrain(absPath: string, trailingSlash: boolean): WorkerPathResolution {
    if (isWithin("/tmp", absPath) || isWithin("/proc", absPath) || isWithin("/dev", absPath))
      return { kind: "unknown" };

    // Restricted profile (`restrictedMounts`, `worker-launcher.ts`) starts from an
    // empty root with only `RESTRICTED_SYSTEM_ROOTS`, `brain`, and `restricted.readPaths`.
    // It does not mount host `maskPaths` or `HOST_FILE_MASKS`.
    if (view.profile === "restricted") {
      if (RESTRICTED_SYSTEM_ROOTS.some((root) => isWithin(root, absPath)))
        return { kind: "unknown" };
      if (!hasExplicitReadPaths) return { kind: "unknown" };
      if (
        knownReadPaths.some(
          (rp) => isWithin(rp, absPath) || isWithin(absPath, rp, { includeRoot: false }),
        )
      )
        return { kind: "unknown" };
      return { kind: "absent" };
    }

    // Strict profile (`maintenanceMounts` + `runtimeMaskOverlays`, `worker-launcher.ts`):
    // 1. Individual file masks (`HOST_FILE_MASKS` and canonical file `maskPaths`) always
    //    overlay, including inside `readPaths`.
    for (const maskedFile of maskFilePaths) {
      if (absPath === maskedFile) return trailingSlash ? { kind: "absent" } : { kind: "other" };
      if (isWithin(maskedFile, absPath, { includeRoot: false })) return { kind: "absent" };
    }
    // 2. Without the complete `readPaths` set, any masked directory could still contain
    //    a bound-back runtime readPath, so fail closed to "unknown".
    if (!hasExplicitReadPaths) return { kind: "unknown" };
    // 3. `bindBack` restores `readPaths` over parent or equal directory masks; only
    //    strictly nested canonical directory masks (`within(rp, md)` with `rp !== md`)
    //    are re-overlaid by `runtimeMaskOverlays`.
    const coveringReadPaths = knownReadPaths.filter((rp) => isWithin(rp, absPath));
    if (coveringReadPaths.length > 0) {
      const hiddenByNestedDirMask = coveringReadPaths.every((rp) =>
        maskDirPaths.some(
          (md) =>
            isWithin(rp, md, { includeRoot: false }) &&
            isWithin(md, absPath, { includeRoot: false }),
        ),
      );
      return hiddenByNestedDirMask ? { kind: "absent" } : { kind: "unknown" };
    }
    if (knownReadPaths.some((rp) => isWithin(absPath, rp, { includeRoot: false })))
      return { kind: "unknown" };
    // 4. Outside every `readPath`, descendants strictly inside canonical directory
    //    `maskPaths` or `HOST_MASKS` are hidden by empty tmpfs mounts.
    if (maskDirPaths.some((md) => isWithin(md, absPath, { includeRoot: false })))
      return { kind: "absent" };
    if (HOST_MASKS.some((mask) => isWithin(mask, absPath, { includeRoot: false }))) {
      if (absPath === "/run" || absPath.startsWith("/run/brain-")) return { kind: "unknown" };
      return { kind: "absent" };
    }
    return { kind: "unknown" };
  }

  function walkFrom(
    start: WorkerPathResolution,
    rawSegments: readonly string[],
    trailingSlash: boolean,
  ): WorkerPathResolution {
    let current = start;
    for (let i = 0; i < rawSegments.length; i++) {
      const seg = rawSegments[i]!;
      if (!seg || seg === ".") continue;
      if (current.kind === "absent") return { kind: "absent" };
      if (current.kind === "unknown") return { kind: "unknown" };
      if (current.kind !== "directory") return { kind: "absent" };
      if (seg === "..") {
        const parent = dirname(current.workerPath);
        const inBrain = inspectBrainOrAncestor(parent);
        if (!inBrain) return { kind: "unknown" };
        current = inBrain;
        continue;
      }
      const next = current.workerPath === "/" ? `/${seg}` : `${current.workerPath}/${seg}`;
      const inBrain = inspectBrainOrAncestor(next);
      if (inBrain) {
        current = inBrain;
        if (current.kind === "absent" || current.kind === "unknown") return current;
        continue;
      }
      // Entered Region 3 (outside brain checkpoint and its strict ancestors).
      // Never fold `..` across live host paths (G2/symlink safety).
      let target = next;
      for (let j = i + 1; j < rawSegments.length; j++) {
        const rest = rawSegments[j]!;
        if (!rest || rest === ".") continue;
        if (rest === "..") return { kind: "unknown" };
        target = `${target}/${rest}`;
      }
      return inspectOutsideBrain(target, trailingSlash);
    }
    if (trailingSlash && (current.kind === "file" || current.kind === "other"))
      return { kind: "absent" };
    return current;
  }

  function resolve(rawPath: string, cwd?: string): WorkerPathResolution {
    if (!rawPath) return { kind: "absent" };
    if (rawPath.includes("\0")) return { kind: "unknown" };
    const trailingSlash = rawPath.length > 1 && rawPath.endsWith("/");
    if (rawPath.startsWith("/")) {
      return walkFrom({ kind: "directory", workerPath: "/" }, rawPath.split("/"), trailingSlash);
    }
    // G1: relative paths require the runtime-reported working directory for that call.
    if (!cwd || !cwd.startsWith("/") || cwd.includes("\0")) return { kind: "unknown" };
    const base = walkFrom({ kind: "directory", workerPath: "/" }, cwd.split("/"), false);
    if (base.kind !== "directory") return { kind: "unknown" };
    return walkFrom(base, rawPath.split("/"), trailingSlash);
  }

  return { brain, checkpointRoot, resolve };
}
