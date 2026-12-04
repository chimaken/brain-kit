import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { openUrl } from "../src/interactive-review.js";

let spawnSpy: ReturnType<typeof spyOn<typeof Bun, "spawn">> | undefined;

afterEach(() => {
  spawnSpy?.mockRestore();
  spawnSpy = undefined;
});

describe("openUrl (#5154)", () => {
  test("refuses non-http(s) schemes, malformed URLs, and flag-shaped values without spawning", () => {
    const spawned: string[][] = [];
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
      spawned.push(args);
      return { exited: Promise.resolve(0) } as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn);

    for (const bad of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ssh://ithaca.example/repo",
      "data:text/html,hello",
      "not-a-url",
      "-a",
      "--browser=evil",
      "",
    ]) {
      expect(() => openUrl(bad), `REFUSE_${bad || "EMPTY"}`).toThrow(/http|url/i);
    }
    expect(spawned, "BAD_URL_NEVER_SPAWNS_LAUNCHER").toEqual([]);
  });

  test("spawns the platform launcher for valid http and https URLs", () => {
    const spawned: string[][] = [];
    spawnSpy = spyOn(Bun, "spawn").mockImplementation(((args: string[]) => {
      spawned.push(args);
      return { exited: Promise.resolve(0) } as ReturnType<typeof Bun.spawn>;
    }) as typeof Bun.spawn);

    openUrl("http://ithaca.example/jobs/1");
    openUrl("https://ithaca.example/jobs/2?role=captain");

    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.at(-1)).toBe("http://ithaca.example/jobs/1");
    expect(spawned[1]!.at(-1)).toBe("https://ithaca.example/jobs/2?role=captain");
    expect(["open", "xdg-open", "wslview"]).toContain(spawned[0]![0]!);
  });
});
