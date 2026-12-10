/** Google's own approval request, shown only on the controlling terminal. */
import { closeSync, openSync, writeSync } from "node:fs";
import { ReadStream, WriteStream } from "node:tty";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";

export interface GoogleTerminal {
  choose(request: McpApproval, signal: AbortSignal): Promise<string | null>;
  answered(line: string): void;
}
// Mail may be quoted in Google's dialog: render controls inert, never terminal escapes.
export const inert = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
/** Preserve message lines, but never let untrusted controls drive the terminal. */
export function renderGoogleApproval(request: McpApproval): string {
  const message = (request.message ?? request.tool).split("\n").map(inert).join("\n");
  return (
    `${message}\n${inert(request.question ?? "Google approval")}\n` +
    request.choices.map((value, i) => `${i + 1}. ${inert(request.labels?.[i] ?? value)}\n`).join("")
  );
}
function openTerminal() {
  let inputFd: number | undefined, outputFd: number | undefined;
  try {
    inputFd = openSync("/dev/tty", "r");
    outputFd = openSync("/dev/tty", "w");
    return { input: new ReadStream(inputFd), output: new WriteStream(outputFd) };
  } catch {
    if (inputFd !== undefined) closeSync(inputFd);
    if (outputFd !== undefined) closeSync(outputFd);
    return null;
  }
}
/** Test dependencies replace the terminal streams and the five-minute prompt deadline. */
export function createGoogleTerminal(
  deps: {
    open?: () => { input: Readable; output: Writable } | null;
    timeoutMs?: number;
    write?: (line: string) => void;
  } = {},
): GoogleTerminal {
  let tail = Promise.resolve();
  async function choose(request: McpApproval, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return null;
    let streams: ReturnType<NonNullable<typeof deps.open>>;
    // A terminal that cannot be opened declines, like no terminal at all.
    try {
      streams = (deps.open ?? openTerminal)();
    } catch {
      return null;
    }
    if (!streams) return null;
    const { input, output } = streams;
    const rl = createInterface({ input, output, terminal: true });
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? 5 * 60_000);
    try {
      output.write(renderGoogleApproval(request));
      const answer = await rl.question("Choice (blank declines): ", {
        signal: AbortSignal.any([signal, timeout.signal]),
      });
      if (!/^[1-9]\d*$/.test(answer.trim())) return null;
      return request.choices[Number(answer.trim()) - 1] ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      rl.close();
      input.destroy();
      output.destroy();
    }
  }
  return {
    choose(request, signal) {
      const answer = tail.then(() => choose(request, signal));
      tail = answer.then(
        () => {},
        () => {},
      );
      return answer;
    },
    answered(line) {
      if (deps.write) {
        deps.write(inert(line));
        return;
      }
      let fd: number | undefined;
      try {
        fd = openSync("/dev/tty", "w");
        writeSync(fd, `${inert(line)}\n`);
      } catch {
        /* No controlling terminal: no disclosure on stdout or stderr. */
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
}
export const googleTerminal = createGoogleTerminal();

/** What disconnect will do, shown before the owner confirms it (#5124). */
export interface GoogleDisconnectPlan {
  account: string | null;
  home: string;
  /** The Google files in the home it removes. */
  files: string[];
  /** Whether it asks Google to revoke the grant, and why not when it does not. */
  revoke: { will: true } | { will: false; why: string };
  /** The ledger stores it empties for the account (#5128): its writes' undo records. */
  stores: string[];
  unreachable: string[];
}

/** Asks the owner to confirm a disconnect: true or false, or null when nobody can be asked. */
export type GoogleDisconnectConfirm = (plan: GoogleDisconnectPlan) => Promise<boolean | null>;

/** The plan as the prompt shows it; untrusted controls are rendered inert. */
function renderGoogleDisconnectPlan(plan: GoogleDisconnectPlan): string {
  return [
    `Disconnect ${inert(plan.account ?? "the Google account")} from brain google?`,
    plan.revoke.will
      ? "This revokes brain-kit's access at Google,"
      : `Google is not asked to revoke the access (${inert(plan.revoke.why)}),`,
    `then deletes from ${inert(plan.home)}:`,
    ...(plan.files.length
      ? plan.files.map((file) => `  ${inert(file)}`)
      : ["  nothing: no Google file is there"]),
    ...(plan.stores.length
      ? [
          `and empties the account's undo records in the Google ledger: ${plan.stores.map(inert).join(", ")}.`,
        ]
      : []),
    `It cannot reach: ${plan.unreachable.map(inert).join(", ")}.`,
    "",
  ].join("\n");
}

/** Test dependencies replace the terminal streams and the prompt deadline. */
function createGoogleDisconnectConfirm(
  deps: { open?: () => { input: Readable; output: Writable } | null; timeoutMs?: number } = {},
): GoogleDisconnectConfirm {
  return async (plan) => {
    let streams: ReturnType<NonNullable<typeof deps.open>>;
    try {
      streams = (deps.open ?? openTerminal)();
    } catch {
      return null;
    }
    if (!streams) return null;
    const { input, output } = streams;
    const rl = createInterface({ input, output, terminal: true });
    const timeout = AbortSignal.timeout(deps.timeoutMs ?? 5 * 60_000);
    try {
      output.write(renderGoogleDisconnectPlan(plan));
      const answer = await rl.question("Type yes to disconnect: ", { signal: timeout });
      return answer.trim().toLowerCase() === "yes";
    } catch {
      return false;
    } finally {
      rl.close();
      input.destroy();
      output.destroy();
    }
  };
}
export const googleDisconnectConfirm = createGoogleDisconnectConfirm();

export function googleApproval(terminal: GoogleTerminal | null) {
  return async (request: McpApproval, signal: AbortSignal): Promise<string | null> => {
    if (
      request.operation === "gmail.search" &&
      request.tool === "get_thread" &&
      request.choices.includes("ALLOW_ONCE")
    ) {
      terminal?.answered("Google approval: gmail.search get_thread — answered Allow once.");
      return "ALLOW_ONCE";
    }
    return terminal?.choose(request, signal) ?? null;
  };
}
