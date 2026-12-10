/** Host-only per-use provenance retained across rewrite and lock waits. */
import { STALE_SAFETY_ADMISSION } from "@schlessera/brain-ui-sdk/internal";
import {
  type AdmissionSafety,
  type AdmissionSafetySnapshot,
} from "@schlessera/brain-ui-sdk/server";
import { commitOutwardPlan, prepareOutwardPlan } from "@schlessera/brain-host-runtime/internal";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import type { TurnContext } from "./turn-context.js";

type Admission = {
  input: string;
  safety?: AdmissionSafety;
  before?: AdmissionSafetySnapshot;
  approved: boolean;
};
const admissions = new WeakMap<
  TurnContext,
  { bridge: BackendBridge | null; calls: Map<string, Admission> }
>();
const key = (tool: string, id: string) => JSON.stringify([tool, id]);

export function rememberPiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
  input: unknown,
  before: AdmissionSafetySnapshot | undefined,
  approved: boolean,
  safety: AdmissionSafety | undefined,
): void {
  let state = admissions.get(turn);
  if (!state || state.bridge !== turn.bridge) {
    state = { bridge: turn.bridge, calls: new Map() };
    admissions.set(turn, state);
  }
  const identity = key(tool, id);
  if (!state.calls.has(identity) && state.calls.size >= 2000)
    throw new Error("Pi tool admission capacity exceeded");
  state.calls.set(identity, { input: JSON.stringify(input), before, approved, safety });
}

/** The dispatching continuation revalidates the original grant after settlement. */
export function pendingPiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
): Iterable<Promise<void>> {
  const state = admissions.get(turn);
  const admitted = state?.bridge === turn.bridge ? state.calls.get(key(tool, id)) : undefined;
  return (
    (admitted?.safety ?? turn.bridge?.admissionSafety)?.pendingRecording?.(
      admitted?.before,
      turn.signal ?? undefined,
    ) ?? []
  );
}

/** No approval or replay: re-evaluate only the authority this exact call already obtained. */
export function revalidatePiAdmission(
  turn: TurnContext,
  tool: string,
  id: string,
  input: unknown,
  consume = false,
): string | null {
  if (turn.signal?.aborted) return "Turn cancelled before tool admission.";
  const state = admissions.get(turn),
    admitted = state?.calls.get(key(tool, id));
  if (state?.bridge !== turn.bridge || !admitted || admitted.input !== JSON.stringify(input))
    return turn.bridge?.admissionSafety ? STALE_SAFETY_ADMISSION : null;
  const plan = prepareOutwardPlan({
    toolName: tool,
    shellToolName: "bash",
    input,
    allow: turn.commandPolicy?.outwardAllow,
    taint: turn.commandPolicy?.taint,
    safety: admitted.safety,
    autonomous: !!turn.autonomous,
    voice: turn.posture === "voice",
    configurationRoot: turn.configurationRoot,
    maintenance: turn.maintenance,
  });
  const refused = commitOutwardPlan(plan, {
    bridge: turn.bridge,
    safety: admitted.safety,
    before: admitted.before,
    approved: admitted.approved,
    signal: turn.signal,
  });
  if (!refused && consume) state!.calls.delete(key(tool, id));
  return refused;
}

/** Revoke a consumed or refused ticket; this never grants authority. */
export function forgetPiAdmission(turn: TurnContext, tool: string, id: string): void {
  admissions.get(turn)?.calls.delete(key(tool, id));
}
