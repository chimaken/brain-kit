/**
 * Named private homes no worker view may show (#5540): the directories a host
 * masks at boot because each holds a credential (the Google homes), named so
 * a refusal can say which one without its path. A host registers them per
 * brain, with the operator settings whose paths a worker may bind, and the
 * launcher checks every bind of every launch for that brain against them
 * (`workerCommand`, `worker-launcher.ts`): a bind source that is a home, or
 * lies inside one, refuses the launch, as does one that holds a home in a
 * view that masks nothing (a restricted or Git transport worker). The check
 * reads the finished mount plan, so it covers whatever a backend, an injected
 * backend registry or a later envelope adds, and refuses only what a launch
 * would actually bind.
 */
import { realpathSync } from "node:fs";
import { normalize } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";
import { kernelRealpath } from "./worker-private-state.js";

/** A private home as the host masked it at boot, with the name a refusal gives it instead of its path. */
export interface WorkerPrivateHome {
  /** Canonical, as boot masked it; compared as it stands, so a home moved since boot still counts. */
  readonly path: string;
  readonly name: string;
}

/** An operator setting whose path a worker may bind, so a refusal names the setting. */
export interface WorkerHomeSetting {
  readonly setting: string;
  readonly path: string;
}

/** What one host registers for a brain. */
export interface WorkerPrivateHomes {
  readonly homes: readonly WorkerPrivateHome[];
  readonly settings?: readonly WorkerHomeSetting[];
}

/** Brain -> registrations. One registry per process, whichever copy of this package a caller loaded. */
const REGISTRY = Symbol.for("@schlessera/brain-ui-sdk/worker-private-homes-registry");
const registry: Map<string, Set<WorkerPrivateHomes>> = ((globalThis as Record<symbol, unknown>)[
  REGISTRY
] ??= new Map()) as Map<string, Set<WorkerPrivateHomes>>;

const brainKey = (brain: string): string => {
  try {
    return kernelRealpath(brain);
  } catch {
    return normalize(brain);
  }
};

/** Register the private homes of one brain's host; returns its disposer. */
export function registerWorkerPrivateHomes(brain: string, homes: WorkerPrivateHomes): () => void {
  const key = brainKey(brain);
  const set = registry.get(key) ?? new Set<WorkerPrivateHomes>();
  set.add(homes);
  registry.set(key, set);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    set.delete(homes);
    if (!set.size && registry.get(key) === set) registry.delete(key);
  };
}

/** Every home and setting registered for a brain, by every host in this process. */
export function workerPrivateHomes(brain: string): {
  homes: WorkerPrivateHome[];
  settings: WorkerHomeSetting[];
} {
  const registered = [...(registry.get(brainKey(brain)) ?? [])];
  return {
    homes: registered.flatMap((entry) => entry.homes),
    settings: registered.flatMap((entry) => entry.settings ?? []),
  };
}

/** What a bind is, for a refusal that cannot name a setting. */
export const WORKER_BIND_ROLES = {
  bound: "A path this worker binds",
  transportMirror: "The Git transport's mirror",
  transportRemote: "The brain's local Git remote",
  transportRead: "A path the Git transport reads",
} as const;

/** The refusal's text: the setting or role and the home's name, never a path. */
function refusalMessage(subject: string, home: string, holds: boolean, setting: boolean): string {
  return (
    `${subject} ${holds ? "holds" : "is"} ${home}${holds ? ", in a view that masks nothing" : ", or a path inside it"}: ` +
    "a worker would see that home, so this launch did not start. " +
    `${setting ? `Point ${subject} at a path apart from it` : "Move that path apart from it"}; the next launch is checked again.`
  );
}

/** A launch refused because it would bind a named private home (#5540). Never a `WorkerHostError`: the host is fine. */
export class WorkerPrivateHomeError extends BackendRequestError {
  constructor(
    /** The setting, or the bind's role when no setting names it. */
    readonly subject: string,
    /** The home's name. */
    readonly home: string,
    /** The bind holds the home rather than lying inside it. */
    readonly holds: boolean,
    setting: boolean,
  ) {
    super(refusalMessage(subject, home, holds, setting));
    this.name = "WorkerPrivateHomeError";
  }
}

/**
 * Whether `message` is, exactly, a refusal this registry would give for a
 * brain: a backend reports a launch failure as an error frame, or a host
 * relays a thrown one as one, and the frame keeps only the message. Matched
 * against what the registered names compose, so only a message the host
 * itself built is recognized, and it names a setting and a home, never a path.
 */
export function workerPrivateHomeRefusal(
  brain: string,
  message: string,
): { subject: string; home: string } | undefined {
  const { homes, settings } = workerPrivateHomes(brain);
  const subjects: [string, boolean][] = [
    ...settings.map(({ setting }): [string, boolean] => [setting, true]),
    ...Object.values(WORKER_BIND_ROLES).map((role): [string, boolean] => [role, false]),
  ];
  for (const { name } of homes)
    for (const [subject, setting] of subjects)
      for (const holds of [false, true])
        if (refusalMessage(subject, name, holds, setting) === message)
          return { subject, home: name };
  return undefined;
}

/** A path as Bun and as the kernel resolve it, and as written: a bind lands on one of them. */
function resolutions(path: string): string[] {
  const names = new Set([normalize(path)]);
  try {
    names.add(realpathSync(path));
  } catch {
    /* Missing: bubblewrap fails on it; the written name still counts. */
  }
  try {
    names.add(kernelRealpath(path));
  } catch {
    /* As above. */
  }
  return [...names];
}

/** The setting a bound path comes from: the setting's path itself, a directory it names, or a package directory holding it. */
function settingOf(
  sources: readonly string[],
  settings: readonly WorkerHomeSetting[],
): string | undefined {
  const named = settings.map((entry) => ({
    setting: entry.setting,
    paths: resolutions(entry.path),
  }));
  const match = (test: (path: string, source: string) => boolean) =>
    named.find(({ paths }) => paths.some((path) => sources.some((source) => test(path, source))))
      ?.setting;
  return (
    match((path, source) => path === source) ??
    match((path, source) => isWithin(path, source)) ??
    match((path, source) => isWithin(source, path))
  );
}

const BIND_OPTIONS = new Set([
  "--bind",
  "--ro-bind",
  "--bind-try",
  "--ro-bind-try",
  "--dev-bind",
  "--dev-bind-try",
]);

/**
 * Refuse a launch whose mount plan binds a registered home of its brain
 * (#5540). `mounts` is the bubblewrap mount section, before any variable or
 * the command. A bind source that is a home, or lies inside one, puts the
 * home in view whatever masks follow: laying the home's mask again over it
 * would leave the bound path empty. `unmasked` marks a view laid from an
 * empty root with no host mask (a restricted or Git transport worker), where
 * a bind that holds a home shows it too; elsewhere the home's own mask is
 * laid again inside such a bind (`runtimeMaskOverlays`). `roles` names a bind
 * by the source the caller knows it as, for a refusal no setting explains.
 */
export function assertNoPrivateHomeBind(
  brain: string,
  mounts: readonly string[],
  options: { unmasked: boolean; roles?: ReadonlyMap<string, string> },
): void {
  const { homes, settings } = workerPrivateHomes(brain);
  if (!homes.length) return;
  for (let at = 0; at < mounts.length - 2; at++) {
    if (!BIND_OPTIONS.has(mounts[at]!)) continue;
    const sources = resolutions(mounts[at + 1]!);
    at += 2;
    for (const home of homes) {
      const inside = sources.some((source) => isWithin(home.path, source));
      const holds =
        !inside &&
        options.unmasked &&
        sources.some((source) => isWithin(source, home.path, { trailingSeparator: "boundary" }));
      if (!inside && !holds) continue;
      const setting = settingOf(sources, settings);
      const role = sources.map((source) => options.roles?.get(source)).find(Boolean);
      throw new WorkerPrivateHomeError(
        setting ?? role ?? WORKER_BIND_ROLES.bound,
        home.name,
        holds,
        Boolean(setting),
      );
    }
  }
}
