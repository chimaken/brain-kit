/**
 * Google host tools in Activity (#5125, epic #4201; plan
 * [`docs/plans/google-workspace.md`](../../../../docs/plans/google-workspace.md)).
 *
 * A Google tool's input and output are Google content, so Activity never
 * keeps either: the recorder stores a record of the call in their place
 * (`googleInputRecord`, `googleOutputRecord`) and a fixed reason when the
 * call failed. A Google tool span's outcome and error reason are kept at
 * most `GOOGLE_SPAN_RETENTION_MS`, whatever the detail retention, and a run's
 * rollup, which is kept forever, never takes its failure reason from one.
 *
 * Whether a tool is a Google tool is decided by membership in the catalog's
 * `GOOGLE_TOOL_NAMES`, in every name a backend gives it, so a tool added to
 * the catalog is covered here without a change.
 *
 * A chat that holds Google data (#5124's mark, the host marking it during the
 * turn, or a turn's own Google call) keeps no free model text either (#5537):
 * a subagent's transcript, summary and description, and a subagent call's
 * input and output, are stored as `googleTextRecord`; a failed subagent call
 * and a run whose runtime reported a failure keep fixed reasons, and the
 * roadblock classifier reads a subagent call's fixed reason, never its output.
 */
import {
  GOOGLE_TOOL_NAMES,
  parseGoogleToolCall,
  type GoogleOperation,
  type GoogleToolName,
} from "@schlessera/brain-common/internal/google-operations";
import { SPAN_TOOL_NAME_PREFIX } from "@schlessera/brain-ui-sdk/protocol";
import { visibleToolName, type ToolAdapter } from "@schlessera/brain-ui-sdk/tool-contracts";

/** Every backend adapter: a new one does not compile here until its tool names are covered. */
const ADAPTERS: Record<ToolAdapter, true> = { claude: true, pi: true };

/** Each name a Google tool reaches the recorder with (pi's plain name, Claude's `mcp__brain-ui__` one), to the catalog name. */
const GOOGLE_TOOL_NAME_FORMS: ReadonlyMap<string, GoogleToolName> = new Map(
  GOOGLE_TOOL_NAMES.flatMap((name) =>
    (Object.keys(ADAPTERS) as ToolAdapter[]).map(
      (adapter) => [visibleToolName(name, adapter), name] as const,
    ),
  ),
);

/** The span name the recorder gives a Google tool call, in every name form. */
export const GOOGLE_TOOL_SPAN_NAMES: readonly string[] = Object.freeze(
  [...GOOGLE_TOOL_NAME_FORMS.keys()].map((name) => `${SPAN_TOOL_NAME_PREFIX}${name}`),
);
const GOOGLE_SPAN_NAME_SET: ReadonlySet<string> = new Set(GOOGLE_TOOL_SPAN_NAMES);

/** Whether a tool name, as a backend's frame carries it, is a Google host tool. */
export function isGoogleActivityTool(toolName: string): boolean {
  return GOOGLE_TOOL_NAME_FORMS.has(toolName);
}

/** Whether a stored span is a Google tool call's span, by its name. */
export function isGoogleToolSpan(span: { name: string }): boolean {
  return GOOGLE_SPAN_NAME_SET.has(span.name);
}

/** A Google tool span and its events are pruned once this old, whatever the detail retention. */
export const GOOGLE_SPAN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Google tool spans pruned per prune call, so writers are not starved. */
export const GOOGLE_SPAN_PRUNE_BATCH = 1000;

/** The reason a failed Google tool span records in place of the tool's output. */
export const GOOGLE_TOOL_ERROR_REASON =
  "The Google tool returned an error. Activity keeps no Google output.";

/**
 * What a Google tool's `tool_input` event holds: the catalog operation the
 * input names (null when it names none), as the call's `google_call` audit
 * line records it, and the serialized input's size in UTF-8 bytes. Never a
 * query, an address, an id, a label or a body.
 */
interface GoogleInputRecord {
  withheld: "google";
  operation: GoogleOperation | null;
  bytes: number;
}

/** What a Google tool's `tool_output` event holds, error output included: the output's size in UTF-8 bytes. */
interface GoogleOutputRecord {
  withheld: "google";
  bytes: number;
}

/** The `tool_input` record of a Google tool call, given the input and its serialization. */
export function googleInputRecord(
  toolName: string,
  input: unknown,
  serialized: string,
): GoogleInputRecord {
  return {
    withheld: "google",
    operation: operationOf(toolName, input),
    bytes: Buffer.byteLength(serialized, "utf8"),
  };
}

/** The `tool_output` record of a Google tool call. */
export function googleOutputRecord(output: string): GoogleOutputRecord {
  return { withheld: "google", bytes: Buffer.byteLength(output, "utf8") };
}

/** What Activity keeps of model text in a chat that holds Google data (#5537): the record a Google tool's output gets. */
export function googleTextRecord(text: string): GoogleOutputRecord {
  return googleOutputRecord(text);
}

/** The reason a failed subagent call records in a chat that holds Google data, in place of its output (#5537). */
export const GOOGLE_CHAT_SUBAGENT_ERROR_REASON =
  "The subagent returned an error. Activity keeps no model text in a chat that holds Google data.";

/**
 * The reason a run records in a chat that holds Google data when its runtime's
 * result reported a failure (#5537): the runtime's own text can repeat what
 * the model read. A reason the host gives itself is kept as it is.
 */
export const GOOGLE_CHAT_RUN_ERROR_REASON =
  "The runtime reported an error. Activity keeps no runtime error text in a chat that holds Google data.";

/** The tool each backend starts a subagent with: Claude's `Agent`, the pi-subagents extension's `subagent`. */
const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "subagent"]);

/** Whether a tool name, as a backend's frame carries it, starts a subagent. */
export function isSubagentActivityTool(toolName: string): boolean {
  return SUBAGENT_TOOL_NAMES.has(toolName);
}

function operationOf(toolName: string, input: unknown): GoogleOperation | null {
  const tool = GOOGLE_TOOL_NAME_FORMS.get(toolName);
  if (!tool) return null;
  try {
    const parsed = parseGoogleToolCall(tool, input);
    return parsed.ok ? parsed.call.operation : null;
  } catch {
    // An input the schema cannot even read names no operation.
    return null;
  }
}
