/**
 * The repository's local composite actions (#5259). `ci.yml` and
 * `heavy-feedback.yml` share their setup, planner, workspace-build download
 * and diagnostic upload steps through `uses: ./.github/actions/<name>`. The
 * workflow gates read a job with each such step replaced by the action's own
 * steps, its inputs filled in, so they keep checking what the job runs.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listTree } from "./lib/source";

/** The only local reference a workflow may use: one directory under `.github/actions/`. */
export const LOCAL_ACTION = /^\.\/\.github\/actions\/([a-z0-9-]+)$/;
export type Step = Record<string, any> & {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, any>;
  env?: Record<string, any>;
};
export type Action = {
  name?: string;
  description?: string;
  inputs?: Record<string, { description?: string; required?: boolean; default?: string }>;
  runs?: { using?: string; steps?: Step[] };
};

/** Every `.github/actions/<name>/action.yml` in the tree the gates read, parsed; text keeps the source for the pin check. */
export function loadActions(root: string): Record<string, { action: Action; text: string }> {
  const actions: Record<string, { action: Action; text: string }> = {};
  for (const file of listTree(root)) {
    const name = /^\.github\/actions\/([^/]+)\/action\.ya?ml$/.exec(file)?.[1];
    if (!name) continue;
    const text = readFileSync(join(root, file), "utf8");
    let action: Action;
    try {
      action = Bun.YAML.parse(text) as Action;
    } catch {
      action = {};
    }
    actions[name] = { action: action ?? {}, text };
  }
  return actions;
}

const fill = (value: unknown, inputs: Record<string, string>): any => {
  if (typeof value === "string")
    return value.replace(
      /\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}/g,
      (_, key: string) => inputs[key] ?? "",
    );
  if (Array.isArray(value)) return value.map((entry) => fill(entry, inputs));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, fill(entry, inputs)]),
    );
  return value;
};

/**
 * A step's effective condition once its action's step runs inside it. The
 * outer condition decides whether the action runs at all; an inner `always()`
 * adds nothing, and any other inner condition must hold as well.
 */
function condition(outer: string | undefined, inner: string | undefined): string | undefined {
  if (inner === undefined || inner === "always()" || inner === outer) return outer;
  return `(${outer ?? "success()"}) && (${inner})`;
}

/**
 * `steps` with each local action step replaced by the action's steps. A
 * one-step action's step keeps the outer step's id, name, limit and
 * `continue-on-error`, which apply to it alone. Throws on an unknown action,
 * an undeclared input or a missing required one.
 */
export function expandSteps(
  steps: readonly Step[],
  actions: Record<string, { action: Action }>,
): Step[] {
  return steps.flatMap((step) => {
    const name = LOCAL_ACTION.exec(step.uses ?? "")?.[1];
    if (step.uses?.startsWith("./") && !name)
      throw new Error(`local action ${step.uses} is not a directory under .github/actions/`);
    if (!name) return [step];
    const action = actions[name]?.action;
    if (!action?.runs?.steps) throw new Error(`local action ${step.uses} has no composite steps`);
    const declared = action.inputs ?? {},
      given = step.with ?? {};
    for (const key of Object.keys(given))
      if (!(key in declared)) throw new Error(`local action ${step.uses} declares no input ${key}`);
    const inputs: Record<string, string> = {};
    for (const [key, input] of Object.entries(declared)) {
      if (input?.required && given[key] === undefined)
        throw new Error(`local action ${step.uses} requires input ${key}`);
      inputs[key] = String(given[key] ?? input?.default ?? "");
    }
    const inner = action.runs.steps.map((child) => {
      const filled = fill(child, inputs) as Step;
      const effective = condition(step.if, child.if);
      const { if: _, ...rest } = filled;
      return effective === undefined ? rest : { ...rest, if: effective };
    });
    if (inner.length === 1)
      for (const key of ["id", "name", "timeout-minutes", "continue-on-error"] as const) {
        if (step[key] !== undefined) inner[0]![key] = step[key];
      }
    return inner;
  });
}

/** `workflow` with every job's local action steps expanded; the input is not changed. */
export function expandWorkflow<W extends { jobs?: Record<string, { steps?: Step[] }> }>(
  workflow: W,
  actions: Record<string, { action: Action }>,
): W {
  const copy = structuredClone(workflow);
  for (const job of Object.values(copy.jobs ?? {}))
    if (job?.steps) job.steps = expandSteps(job.steps, actions);
  return copy;
}
