/** Google's own approval request, shown only on the controlling terminal. */
import { closeSync, openSync } from "node:fs";
import { ReadStream, WriteStream } from "node:tty";
import { createInterface } from "node:readline/promises";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";

export interface GoogleTerminal {
  choose(request: McpApproval, signal: AbortSignal): Promise<string | null>;
}
// Mail may be quoted in Google's dialog: render controls inert, never terminal escapes.
const inert = (value: string) => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, char => `\\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);
export const googleTerminal: GoogleTerminal = {
  async choose(request, signal) {
    let inputFd: number | undefined, outputFd: number | undefined;
    try {
      inputFd = openSync("/dev/tty", "r"); outputFd = openSync("/dev/tty", "w");
    } catch {
      if (inputFd !== undefined) closeSync(inputFd);
      if (outputFd !== undefined) closeSync(outputFd);
      return null;
    }
    const input = new ReadStream(inputFd), output = new WriteStream(outputFd);
    const rl = createInterface({ input, output, terminal: true });
    try {
      output.write(`${inert(request.message ?? request.tool)}\n${inert(request.question ?? "Google approval")}\n`);
      request.choices.forEach((value, i) => output.write(`${i + 1}. ${inert(request.labels?.[i] ?? value)}\n`));
      const answer = await rl.question("Choice (blank declines): ", { signal });
      if (!/^[1-9]\d*$/.test(answer.trim())) return null;
      return request.choices[Number(answer.trim()) - 1] ?? null;
    } catch { return null; }
    finally { rl.close(); input.destroy(); output.destroy(); }
  },
};

export function googleApproval(terminal: GoogleTerminal | null, stderr: (line: string) => void) {
  return async (request: McpApproval, signal: AbortSignal): Promise<string | null> => {
    if (request.operation === "gmail.search" && request.tool === "get_thread" && request.choices.includes("ALLOW_ONCE")) {
      stderr("Google approval: gmail.search get_thread — answered Allow once.");
      return "ALLOW_ONCE";
    }
    return terminal?.choose(request, signal) ?? null;
  };
}
