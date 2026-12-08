import { expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a refused follow-up is reported as the turn's error instead of crashing the worker (#5250)", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-follow-up-"));
  try {
    const messages = [
      {
        type: "init",
        backend: { brainPath: root },
        env: { caps: {} },
        sessionId: "11111111-1111-4111-8111-111111111111",
        resume: false,
        agentFiles: {},
      },
      { type: "prompt", text: "Return to Ithaca" },
      { type: "followUp", text: "And bring the crew" },
    ];
    const input = join(root, "stdin"),
      output = join(root, "stdout"),
      diagnostic = join(root, "stderr");
    writeFileSync(input, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    // Regular-file stdio also works where the host disallows Bun socket pipes.
    const fds = [openSync(input, "r"), openSync(output, "w"), openSync(diagnostic, "w")];
    let code: number;
    try {
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "fixtures/worker-follow-up-probe.ts"), root],
        { stdin: fds[0], stdout: fds[1], stderr: fds[2] },
      );
      code = await child.exited;
    } finally {
      fds.forEach((fd) => closeSync(fd));
    }
    const stderr = readFileSync(diagnostic, "utf8");
    expect(stderr, "REFUSED_FOLLOW_UP_IS_NOT_AN_UNHANDLED_REJECTION").not.toContain(
      "Odysseus follow-up refused",
    );
    expect(code, "REFUSED_FOLLOW_UP_DOES_NOT_CRASH_THE_WORKER").toBe(0);
    const frames = readFileSync(output, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      frames.filter((frame) => frame.type === "error"),
      "REFUSED_FOLLOW_UP_IS_REPORTED",
    ).toEqual([{ type: "error", message: "Error: Odysseus follow-up refused" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
