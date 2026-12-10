/** The red-main record's own ref (#2942, #5259): a compare-and-swap Git store, never a branch lock. */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  githubServerTime,
  RED_MAIN_REF,
  redMainFile,
  RedMainStore,
} from "../red-main/red-main-store";
import { declareFix, emptyRedMain, openRed } from "../red-main/red-main";
import { git } from "../../packages/core/tests/git-fixture";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const NOW = Date.parse("2026-07-12T00:00:00Z");
const failure = {
  test: "tests/raft.test.ts",
  category: "unit" as const,
  verdict: "real" as const,
  reasons: ["in-affected-closure"],
  run: 11,
  sha: "c".repeat(40),
};
const red = () =>
  openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [failure] }, NOW);

function remoteFixture(clients = ["client"]) {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-red-main-store-"));
  dirs.push(dir);
  const remote = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", remote);
  for (const name of clients) {
    mkdirSync(join(dir, name));
    git(join(dir, name), "init", "-q");
    git(join(dir, name), "remote", "add", "origin", remote);
  }
  return { dir, remote, root: join(dir, clients[0]!) };
}

test("the first read is the empty record, and each write is one commit holding only the record, parented by the inspected one", () => {
  const { remote, root } = remoteFixture();
  const store = new RedMainStore(root);
  expect(store.read(), "EMPTY_BEFORE_THE_FIRST_WRITE").toEqual({
    oid: null,
    redMain: emptyRedMain(),
  });
  expect(store.publishRedMain(store.read(), red())).toBe(true);
  const first = store.read();
  expect(first.redMain.open?.run).toBe(11);
  expect(git(remote, "ls-tree", "--name-only", RED_MAIN_REF), "ONLY_THE_RECORD").toBe(
    "red-main.json",
  );
  expect(store.publishRedMain(first, declareFix(first.redMain, 7, NOW + 1))).toBe(true);
  expect(git(remote, "rev-parse", `${RED_MAIN_REF}^`), "PARENTED_BY_THE_INSPECTED_COMMIT").toBe(
    first.oid!,
  );
  expect(store.read().redMain.open?.fixes).toEqual([7]);
});

test("a write from a stale snapshot loses to the write that moved the ref, and changes nothing", () => {
  const { remote, root } = remoteFixture();
  const store = new RedMainStore(root);
  expect(store.publishRedMain(store.read(), red())).toBe(true);
  const stale = store.read();
  expect(store.publishRedMain(stale, declareFix(stale.redMain, 7, NOW + 1))).toBe(true);
  const head = git(remote, "rev-parse", RED_MAIN_REF);
  expect(
    store.publishRedMain(stale, declareFix(stale.redMain, 9, NOW + 2)),
    "STALE_WRITE_REFUSED",
  ).toBe(false);
  expect(git(remote, "rev-parse", RED_MAIN_REF), "REF_UNCHANGED").toBe(head);
  expect(store.read().redMain.open?.fixes).toEqual([7]);
});

test("two processes publishing from one snapshot through a real remote: exactly one wins", async () => {
  const { dir } = remoteFixture(["one", "two"]);
  const script = join(dir, "contender.ts"),
    source = resolve(import.meta.dir, "../red-main/red-main-store.ts"),
    record = resolve(import.meta.dir, "../red-main/red-main.ts");
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from "node:fs";
    import { RedMainStore } from ${JSON.stringify(source)};
    import { declareFix, emptyRedMain, openRed } from ${JSON.stringify(record)};
    const [root, number, barrier] = process.argv.slice(2), store = new RedMainStore(root), snapshot = store.read();
    writeFileSync(barrier + number, "ready"); while (!existsSync(barrier + "1") || !existsSync(barrier + "2")) await Bun.sleep(5);
    if (number === "2") while (!existsSync(barrier + "published")) await Bun.sleep(5);
    const red = openRed(emptyRedMain(), { firstBad: "c".repeat(40), run: 11, failures: [${JSON.stringify(failure)}] }, ${NOW});
    const published = store.publishRedMain(snapshot, declareFix(red, Number(number), ${NOW}));
    if (number === "1") writeFileSync(barrier + "published", "done");
    console.log(JSON.stringify({ published }));`,
  );
  const children = ["1", "2"].map((id, index) =>
    Bun.spawn(
      [process.execPath, script, join(dir, index ? "two" : "one"), id, join(dir, "barrier-")],
      { stdout: "pipe", stderr: "pipe" },
    ),
  );
  const results = await Promise.all(
    children.map(async (child) => {
      const [code, out, err] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(code, err).toBe(0);
      return JSON.parse(out).published as boolean;
    }),
  );
  expect(results, "ONLY_ONE_REMOTE_WRITE_SUCCEEDS").toEqual([true, false]);
  expect(new RedMainStore(join(dir, "two")).read().redMain.open?.fixes).toEqual([1]);
});

test("a red-main commit holding anything but the record fails closed", () => {
  const blob = "a".repeat(40);
  expect(
    () =>
      redMainFile(
        `100644 blob ${blob}\treservation.json\n100644 blob ${blob}\tred-main.json\n`,
        () => "{}",
      ),
    "EXTRA_FILE",
  ).toThrow("Unknown red-main record tree");
  expect(
    () => redMainFile(`100644 blob ${blob}\tred-main.jsonx\n`, () => "{}"),
    "OTHER_NAME",
  ).toThrow("Unknown red-main record tree");
  expect(() => redMainFile("", () => "{}"), "EMPTY_TREE").toThrow("Unknown red-main record tree");
});

test("the authoritative clock rejects missing, stale, malformed and failed HTTP evidence", () => {
  const date = "Sun, 12 Jul 2026 00:00:00 GMT";
  expect(githubServerTime(`HTTP/2.0 200 OK\r\nDate: ${date}\r\n\r\n{}`)).toBe(Date.parse(date));
  for (const response of [
    "",
    `HTTP/2.0 200 OK\n\n{}`,
    `HTTP/2.0 403 Forbidden\nDate: ${date}\n\n{}`,
    `HTTP/2.0 200 OK\nDate: invalid\n\n{}`,
    `HTTP/2.0 200 OK\nDate: ${date}\nAge: 1\n\n{}`,
  ]) {
    expect(() => githubServerTime(response)).toThrow("clock unavailable");
  }
});
