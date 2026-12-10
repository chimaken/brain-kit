/**
 * The standalone Google glue's own rules (#4208): which home is used, where a
 * home may lie, status and credential-bound reads. The commands'
 * envelopes are proven through the real bin in cli-contract.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkGoogleHome,
  selectGoogleHome,
  standaloneGoogleHome,
  type GoogleHomeOwners,
} from "../src/lib/google/home.ts";

import {
  googleFixture,
  GOOGLE_TEST_KEY,
  GOOGLE_TEST_SCOPES,
  fakeTokenFetch,
} from "./support/google.ts";
import { fakeMcp } from "../../common/tests/support/google-mcp.ts";

const dirs: string[] = [];
function dir(prefix = "brain-google-unit-"): string {
  const made = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(made, 0o700);
  dirs.push(made);
  return made;
}
afterEach(() => {
  for (const made of dirs.splice(0)) rmSync(made, { recursive: true, force: true });
});

// Root's directories show as uid 0, or as the overflow uid inside the user namespace CI's unit
// workers run in. The tests know which, and declare it as an owner would with BRAIN_GOOGLE_ROOT_UID.
const ROOT_UID = statSync("/").uid;
const check = (home: string, brainRoot: string, owners: GoogleHomeOwners = {}) =>
  checkGoogleHome(home, brainRoot, { rootUid: ROOT_UID, ...owners });

const env = (over: Partial<ReturnType<typeof base>> = {}) => ({ ...base(), ...over });
function base() {
  return {
    hostHome: undefined as string | undefined,
    tokenKey: undefined as string | undefined,
    hostTokenKey: undefined as string | undefined,
    home: undefined as string | undefined,
    dataHome: "/odysseus/data" as string | undefined,
    userHome: "/odysseus",
    rootUid: undefined as number | undefined,
  };
}

describe("google home selection", () => {
  test("google home: BRAIN_UI_GOOGLE_HOME for host status, else BRAIN_GOOGLE_HOME, else an absolute XDG_DATA_HOME, else ~/.local/share", () => {
    const host = selectGoogleHome(env({ hostHome: "/srv/ithaca/google", home: "/odysseus/own" }));
    expect(host).toMatchObject({
      kind: "host",
      source: "BRAIN_UI_GOOGLE_HOME",
      path: "/srv/ithaca/google",
    });
    expect(selectGoogleHome(env({ home: "/odysseus/own" }))).toMatchObject({
      kind: "standalone",
      source: "BRAIN_GOOGLE_HOME",
      path: "/odysseus/own",
    });
    expect(selectGoogleHome(env())).toMatchObject({
      source: "XDG_DATA_HOME",
      path: "/odysseus/data/brain/google",
    });
    // The XDG spec ignores a relative base directory.
    expect(selectGoogleHome(env({ dataHome: "relative/data" }))).toMatchObject({
      source: "HOME",
      path: "/odysseus/.local/share/brain/google",
    });
    expect(selectGoogleHome(env({ dataHome: undefined }))).toMatchObject({
      source: "HOME",
      path: "/odysseus/.local/share/brain/google",
    });
    // What brain doctor checks is the standalone home, whatever the host's variable says.
    expect(standaloneGoogleHome(env({ hostHome: "/srv/ithaca/google" }))).toMatchObject({
      kind: "standalone",
      source: "XDG_DATA_HOME",
    });
  });
});

describe("google home placement", () => {
  function brain(): string {
    const root = dir("brain-google-brain-");
    writeFileSync(join(root, "brain.config.ts"), "export default {};\n");
    return root;
  }

  test("google home inside or holding a brain repository is refused, through a symlink too", () => {
    const root = brain();
    expect(check(join(root, "state/google"), root)).toMatchObject({
      ok: false,
      reason: "home_inside_brain",
    });
    expect(check(root, root)).toMatchObject({ ok: false, reason: "home_inside_brain" });
    // Another brain repository than the current one.
    const other = brain();
    expect(check(join(other, "google"), root)).toMatchObject({
      ok: false,
      reason: "home_inside_brain",
    });
    const outside = dir();
    expect(check(join(outside, "google"), join(outside, "google", "brain"))).toMatchObject({
      ok: true,
    });
    const holder = dir();
    const held = join(holder, "brain");
    mkdirSync(held);
    writeFileSync(join(held, "brain.config.json"), "{}\n");
    expect(check(holder, held)).toMatchObject({ ok: false, reason: "home_holds_brain" });
    const link = join(dir(), "link");
    symlinkSync(root, link);
    expect(check(join(link, "google"), root)).toMatchObject({
      ok: false,
      reason: "home_inside_brain",
    });
  });

  test("google home: a working directory that is not a brain does not count as one", () => {
    const cwd = dir();
    expect(check(join(cwd, ".local/share/brain/google"), cwd)).toEqual({
      ok: true,
      exists: false,
      path: join(cwd, ".local/share/brain/google"),
    });
  });

  test("google home must be absolute, a directory, this user's and private", () => {
    const root = brain();
    expect(check("relative/google", root)).toMatchObject({ ok: false, reason: "home_invalid" });
    expect(check("/odysseus/\ngoogle", root)).toMatchObject({ ok: false, reason: "home_invalid" });
    const parent = dir();
    const file = join(parent, "file");
    writeFileSync(file, "");
    expect(check(file, root)).toMatchObject({ ok: false, reason: "home_not_directory" });
    const open = join(parent, "open");
    mkdirSync(open);
    chmodSync(open, 0o750);
    expect(check(open, root)).toMatchObject({ ok: false, reason: "home_permissions" });
    const own = join(parent, "own");
    mkdirSync(own, { mode: 0o700 });
    // A directory root owns, below directories root owns: only the home itself is another user's.
    expect(check("/usr", root)).toMatchObject({
      ok: false,
      reason: statSync("/usr").uid === process.getuid?.() ? "home_permissions" : "home_owner",
    });
    expect(check(own, root)).toMatchObject({ ok: true, exists: true });
  });
});

describe("google home ancestry", () => {
  test("google home below a directory another user could rename an entry in is refused; a sticky one is not", () => {
    const root = dir("brain-google-brain-");
    writeFileSync(join(root, "brain.config.ts"), "export default {};\n");
    const shared = dir();
    chmodSync(shared, 0o777);
    expect(check(join(shared, "google"), root)).toMatchObject({
      ok: false,
      reason: "home_ancestor_unsafe",
    });
    expect(check(join(shared, "deeper", "google"), root)).toMatchObject({
      ok: false,
      reason: "home_ancestor_unsafe",
    });
    chmodSync(shared, 0o1777);
    expect(check(join(shared, "google"), root)).toMatchObject({ ok: true, exists: false });
    chmodSync(shared, 0o700);
    // Owned by someone else: told apart by the uid the check is given. A directory uid 0 owns is root's
    // whoever asks, so this needs a caller that is not uid 0 (it is under `--map-root-user`).
    const own = dir();
    if (statSync(own).uid !== 0) {
      const another = check(join(own, "google"), root, { uid: statSync(own).uid + 1 });
      expect(another).toMatchObject({
        ok: false,
        reason: "home_ancestor_unsafe",
        detail: expect.stringContaining(`owned by uid ${statSync(own).uid}`),
      });
      // A user's uid is not the overflow uid, so the refusal points at no variable.
      expect(JSON.stringify(another).includes("BRAIN_GOOGLE_ROOT_UID")).toBe(false);
    }
    chmodSync(own, 0o777);
    expect(check(join(own, "google"), root)).toMatchObject({
      ok: false,
      reason: "home_ancestor_unsafe",
      detail: expect.stringContaining("writable by another user"),
    });
    chmodSync(own, 0o700);
  });

  // Where `/` is the caller's own (real root), `--map-current-user` maps its owner and nothing shows the overflow uid.
  test.skipIf(ROOT_UID === process.getuid?.())(
    "google home in a user namespace: root's directories show the overflow uid, which refuses until BRAIN_GOOGLE_ROOT_UID declares it root's",
    async () => {
      const root = dir("brain-google-brain-");
      writeFileSync(join(root, "brain.config.ts"), "export default {};\n");
      const home = join(dir(), "google");
      const script = `
      const { checkGoogleHome } = await import(${JSON.stringify(join(import.meta.dir, "../src/lib/google/home.ts"))});
      const { resolveEnv } = await import(${JSON.stringify(join(import.meta.dir, "../src/config/env.ts"))});
      const { readFileSync, statSync } = await import("node:fs");
      const home = ${JSON.stringify(home)}, root = ${JSON.stringify(root)};
      const overflow = Number(readFileSync("/proc/sys/kernel/overflowuid", "utf8").trim());
      console.log(JSON.stringify({
        overflow, slash: statSync("/").uid,
        strict: checkGoogleHome(home, root),
        declared: checkGoogleHome(home, root, { rootUid: resolveEnv({ BRAIN_GOOGLE_ROOT_UID: String(overflow) }).google.rootUid }),
        declaredHome: checkGoogleHome("/usr", root, { rootUid: overflow }),
      }));`;
      // Unprivileged, as CI's unit workers run: root is not mapped, so `/` and `/tmp` show the overflow uid.
      const child = Bun.spawn(
        ["unshare", "--user", "--map-current-user", process.execPath, "--no-install", "-e", script],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ code, err: code === 0 ? "" : err }).toEqual({ code: 0, err: "" });
      const seen = JSON.parse(out);
      expect(seen.slash).toBe(seen.overflow);
      // The overflow uid also stands for every other unmapped user: unknown, so it refuses, and says how to declare it.
      expect(seen.strict).toMatchObject({
        ok: false,
        reason: "home_ancestor_unsafe",
        detail: expect.stringContaining(`BRAIN_GOOGLE_ROOT_UID=${seen.overflow}`),
      });
      expect(seen.declared).toEqual({ ok: true, exists: false, path: home });
      // A declared root counts above the home only: a home it owns is another user's.
      expect(seen.declaredHome).toMatchObject({ ok: false, reason: "home_owner" });
    },
    30_000,
  );
});

describe("Google status and read credential guards", () => {
  test("status reports existing unsafe home separately from placement and host checks", async () => {
    const f = googleFixture();
    dirs.push(f.base);
    chmodSync(f.home, 0o750);
    expect(await f.service().status()).toMatchObject({
      ok: true,
      data: { home: { exists: true, ok: false, reason: "home_permissions" } },
    });
    chmodSync(f.home, 0o700);
    expect(
      await f
        .service({
          env: {
            ...f.env,
            BRAIN_UI_GOOGLE_HOME: f.home,
            BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
          },
        })
        .status(),
    ).toMatchObject({
      ok: true,
      data: {
        boundary: "host",
        home: { exists: true, ok: true, hostCheck: "not_checked" },
        statement: expect.stringContaining("does not check"),
      },
    });
  });

  test("status account mismatch and standalone read refuse before any request, and repair recovers", async () => {
    const f = googleFixture();
    dirs.push(f.base);
    await f.token({ account: { email: "penelope@example.com" } });
    const fake = fakeMcp();
    let refreshes = 0;
    try {
      const service = f.service({
        fetch: fake.fetch,
        tokenFetch: async () => {
          refreshes++;
          return fakeTokenFetch();
        },
      });
      expect(await service.status()).toMatchObject({
        ok: true,
        data: {
          state: "unavailable",
          reason: "account_mismatch",
          account: { email: "penelope@example.com" },
          token: { opens: true },
        },
      });
      expect(await service.read("gmail.labels.list", { target: "labels" })).toMatchObject({
        ok: false,
        error: { code: "unavailable", reason: "account_mismatch" },
      });
      expect([refreshes, fake.requests.length]).toEqual([0, 0]);
      await f.token();
      expect(await service.read("gmail.labels.list", { target: "labels" })).toMatchObject({
        ok: true,
        data: { kind: "labels", view: "structured" },
      });
    } finally {
      fake.stop();
    }
  });

  test("status opens the token locally, warns on broader scopes, and diagnoses key and missing scopes", async () => {
    const f = googleFixture();
    dirs.push(f.base);
    // gmail.modify is connect --write's grant (#5518), so only a scope neither connect asks for is broader.
    await f.token({
      scopes: [
        ...GOOGLE_TEST_SCOPES,
        "https://www.googleapis.com/auth/gmail.modify",
        "https://www.googleapis.com/auth/gmail.compose",
      ],
    });
    expect(await f.service().status()).toMatchObject({
      ok: true,
      data: {
        state: "available",
        reason: null,
        token: { present: true, opens: true },
        scopes: {
          broader: ["https://www.googleapis.com/auth/gmail.compose"],
          missing: [],
          write: true,
          warning: expect.stringContaining("beyond"),
        },
      },
    });
    expect(
      await f
        .service({
          env: { ...f.env, BRAIN_GOOGLE_TOKEN_KEY: "another-key-with-thirty-two-characters" },
        })
        .status(),
    ).toMatchObject({
      ok: true,
      data: { reason: "token_key_mismatch", token: { present: true, opens: false } },
    });
    await f.token({ scopes: ["openid", "email"] });
    expect(await f.service().status()).toMatchObject({
      ok: true,
      data: { state: "unavailable", reason: "scopes_missing" },
    });
  });
});
