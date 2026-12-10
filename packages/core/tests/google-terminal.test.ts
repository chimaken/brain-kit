import { expect, test } from "bun:test";
import { PassThrough, Writable } from "node:stream";
import type { McpApproval } from "@schlessera/brain-common/internal/google-mcp";
import { createGoogleTerminal, inert, renderGoogleApproval } from "../src/lib/google/approval.ts";

const controls = "\u001b\u009b\u0007\u202e\n";
const escaped = "\\u001b\\u009b\\u0007\\u202e\\u000a";
const request: McpApproval = {
  operation: "gmail.message.get",
  tool: "get_message",
  arguments: {},
  message: `Penelope${controls}At the loom`,
  question: `Loom${controls}`,
  choices: ["ITHACA_ONCE"],
  labels: [`Allow${controls}`],
};
function terminal(timeoutMs = 1000) {
  const opened: { input: PassThrough; output: Writable; text: string[] }[] = [];
  const tty = createGoogleTerminal({
    timeoutMs,
    open() {
      const input = new PassThrough(),
        text: string[] = [];
      const output = new Writable({
        write(chunk, _encoding, done) {
          text.push(chunk.toString());
          done();
        },
      });
      const item = { input, output, text };
      opened.push(item);
      return item;
    },
    write() {
      throw Error("unexpected notice");
    },
  });
  return { tty, opened };
}

test("Google terminal renders untrusted message lines, question and labels inert", async () => {
  expect(inert(controls)).toBe(escaped);
  const rendered = `Penelope\\u001b\\u009b\\u0007\\u202e\nAt the loom\nLoom${escaped}\n1. Allow${escaped}\n`;
  expect(renderGoogleApproval(request)).toBe(rendered);
  const h = terminal();
  const answer = h.tty.choose(request, new AbortController().signal);
  await Promise.resolve();
  expect(h.opened[0]!.text.join("")).toContain(rendered);
  h.opened[0]!.input.write("1\n");
  expect(await answer).toBe("ITHACA_ONCE");
  expect(h.opened[0]!.input.destroyed).toBe(true);
});

test("Google terminal serializes concurrent prompts until the first closes", async () => {
  const h = terminal(),
    signal = new AbortController().signal;
  const first = h.tty.choose(request, signal),
    second = h.tty.choose(request, signal);
  await Promise.resolve();
  expect(h.opened).toHaveLength(1);
  h.opened[0]!.input.write("1\n");
  expect(await first).toBe("ITHACA_ONCE");
  await Promise.resolve();
  expect(h.opened).toHaveLength(2);
  expect(h.opened[0]!.output.destroyed).toBe(true);
  h.opened[1]!.input.write("\n");
  expect(await second).toBeNull();
});

test("Google terminal never opens a queued prompt whose call was aborted", async () => {
  const h = terminal(),
    aborted = new AbortController();
  const first = h.tty.choose(request, new AbortController().signal),
    second = h.tty.choose(request, aborted.signal);
  await Promise.resolve();
  aborted.abort();
  h.opened[0]!.input.write("1\n");
  expect(await first).toBe("ITHACA_ONCE");
  expect(await second).toBeNull();
  expect(h.opened).toHaveLength(1);
});

test("Google terminal that fails to open declines and leaves the queue usable", async () => {
  let failures = 1;
  const input = new PassThrough(),
    output = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
  const tty = createGoogleTerminal({
    open() {
      if (failures-- > 0) throw Error("no terminal");
      return { input, output };
    },
  });
  const signal = new AbortController().signal;
  const first = tty.choose(request, signal),
    second = tty.choose(request, signal);
  // A rejection would reach the MCP client as a failure, not a decline: compare it by value.
  expect(await first.catch((error: unknown) => error)).toBeNull();
  await Promise.resolve();
  input.write("1\n");
  expect(await second).toBe("ITHACA_ONCE");
});

test("Google terminal timeout declines and closes the streams", async () => {
  const h = terminal(10);
  const answer = h.tty.choose(request, new AbortController().signal);
  // A finite response after the deadline makes a disabled deadline fail by value, not a test hang.
  const late = setTimeout(() => h.opened[0]?.input.write("1\n"), 100);
  try {
    expect(await answer).toBeNull();
  } finally {
    clearTimeout(late);
  }
  expect(h.opened[0]!.input.destroyed).toBe(true);
  expect(h.opened[0]!.output.destroyed).toBe(true);
});
