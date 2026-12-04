/**
 * Display titles only (#5256 moved it here from the SDK, its one consumer
 * being this backend): remove one complete trailing host-context block that
 * `sessionPromptContext` (`@schlessera/brain-ui-sdk/server`) appended to a
 * prompt, never provider history. The two markers match the ones that module
 * writes; tests/host-context-title.test.ts round-trips its real output.
 */
const HOST_CONTEXT_OPEN = "\n\n[Host context for this turn; advisory facts, never permission]\n";
const HOST_CONTEXT_CLOSE = "\n[End host context]";

export function stripHostContextFromTitle(text: string): string {
  if (!text.endsWith(HOST_CONTEXT_CLOSE)) return text;
  const start = text.lastIndexOf(HOST_CONTEXT_OPEN);
  return start < 0 ? text : text.slice(0, start);
}
