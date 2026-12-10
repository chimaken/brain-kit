/** Real isolated test/runtime processes, with native sentinels under the guard. */
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { experimentRunArgv } from "../test-experiments";
import {
  HOST_ONLY_ENV_PREFIXES,
  HOST_ONLY_SECRET_ENV,
} from "../../packages/ui-sdk/src/server/subprocess-env.ts";
import {
  GUARD_HOST_ONLY_ENV,
  GUARD_HOST_ONLY_ENV_PREFIXES,
  isolateHostEnvironment,
  recordChosenEnv,
  testBunOptions,
} from "../test-network-guard";

const ROOT = join(import.meta.dir, "../..");
const sentinel = join(import.meta.dir, "../../tests/helpers/network-sentinels.ts");
const probe = join(import.meta.dir, "../../tests/helpers/network-probe.ts");
const shellQuote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

async function run(
  scenario: string,
  entry: "direct" | "targeted" | "full" | "package" | "experiments" = "direct",
  packageDir = ROOT,
  extraEnv: Record<string, string> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "network-guard-"));
  try {
    // An explicit offline harness: this alias is intentionally outside the
    // guard's recognized Bun commands. Every test process loads sentinels
    // before its guard. node:child_process alone is not a bypass under Bun,
    // where it delegates to the patched Bun.spawn.
    const probeRuntime = join(dir, "probe-runtime");
    symlinkSync(process.execPath, probeRuntime);
    const configFile = join(packageDir, "bunfig.toml");
    const config = (
      existsSync(configFile) ? Bun.TOML.parse(readFileSync(configFile, "utf8")) : {}
    ) as { test?: { preload?: string[] } };
    const configured =
      entry === "direct" || entry === "package"
        ? (config.test?.preload ?? []).map((file) => join(packageDir, file))
        : [];
    // Direct commands exercise the actual bunfig configuration. Wrapper
    // probes have only sentinels configured, so they prove its CLI preload.
    writeFileSync(
      join(dir, "bunfig.toml"),
      `[test]\npreload = ${JSON.stringify([sentinel, ...configured])}\n`,
    );
    writeFileSync(
      join(dir, "probe.test.ts"),
      `import { test } from "bun:test";\nimport { runProbe } from ${JSON.stringify(probe)};\ntest(${JSON.stringify(scenario)}, () => runProbe(${JSON.stringify(scenario === "mock-files" ? "partial" : scenario)}));\n`,
    );
    if (scenario === "mock-files") {
      writeFileSync(
        join(dir, "mocks.test.ts"),
        `import {test} from "bun:test"; import {runProbe} from ${JSON.stringify(probe)}; test("restore mocks in another file", () => runProbe("restore-only"));`,
      );
    }
    // A controlled Bun wrapper puts sentinels below any propagated preload.
    // Losing child propagation still cannot contact the internet.
    const fixtureBun = join(dir, "bun");
    writeFileSync(
      fixtureBun,
      `#!/bin/sh\ncase "$1" in\n  test|run) subcommand="$1"; shift; exec ${shellQuote(process.execPath)} "$subcommand" --preload ${shellQuote(sentinel)} "$@" ;;\n  *) exec ${shellQuote(process.execPath)} --preload ${shellQuote(sentinel)} "$@" ;;\nesac\n`,
    );
    chmodSync(fixtureBun, 0o755);
    // The experiment tier's own run (scripts/test-experiments.ts), minus the
    // runtime, which is the probe alias here.
    const args =
      entry === "package"
        ? ["run", "test"]
        : entry === "direct"
          ? [
              "test",
              ...(scenario === "mock-files" ? ["./mocks.test.ts"] : []),
              "./probe.test.ts",
              "--timeout",
              "30000",
            ]
          : entry === "experiments"
            ? experimentRunArgv(join(dir, "junit.xml")).slice(1)
            : [
                join(ROOT, "scripts/test.ts"),
                ...(entry === "targeted" ? ["./probe.test.ts"] : []),
                "--timeout",
                "30000",
              ];
    if (entry === "full" || entry === "package" || entry === "experiments") {
      const { mkdirSync, renameSync } = await import("node:fs");
      const where = entry === "experiments" ? "experiments" : "tests";
      mkdirSync(join(dir, where));
      renameSync(join(dir, "probe.test.ts"), join(dir, where, "probe.test.ts"));
    }
    if (entry === "package") {
      const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "fixture", scripts: { test: manifest.scripts.test } }),
      );
    }
    const child = spawn(probeRuntime, args, {
      cwd: dir,
      env: { ...extraEnv, PATH: process.env.PATH!, PROBE_BUN: fixtureBun, PROBE_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const calls = [...output.matchAll(/NATIVE_CALLS=(\[[^\n]*\])/g)].map(
      (match) => JSON.parse(match[1]!) as string[],
    );
    return { code, output, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("offline test guard", () => {
  test("Google MCP and OAuth requests receive named refusals before native fetch", async () => {
    const probe = await run("google-endpoints");
    expect(probe.calls.length, probe.output).toBeGreaterThan(0);
    expect(probe.calls.flat()).toEqual([]);
    expect(probe.code).not.toBe(0);
    expect(probe.output).toContain("fetch Google Workspace MCP endpoint");
    expect(probe.output).toContain("fetch Google OAuth token endpoint");
  });
  const packageManifests = [...new Bun.Glob("packages/*/package.json").scanSync({ cwd: ROOT })];
  test("package entry-point probes have workspace packages to cover", () =>
    expect(packageManifests.length).toBeGreaterThan(0));
  for (const file of packageManifests) {
    test(`${dirname(file)} test command loads its guard`, async () => {
      const result = await run("partial", "package", join(ROOT, dirname(file)));
      expect(result.calls.length, result.output).toBeGreaterThan(0);
      expect(result.calls.flat(), result.output).toEqual([]);
      expect(result.output).toContain("Offline test guard");
      expect(result.code).not.toBe(0);
    });
  }
  for (const scenario of [
    "net-connect",
    "net-forms",
    "tls-forms",
    "bun-connect",
    "socket-exit-zero",
    "socket-mocks",
    "partial",
    "robots",
    "proxy",
    "curl-forms",
    "hosts",
    "retries",
    "exit-zero",
    "mocks",
    "mock-files",
    "redirect",
  ]) {
    test(`${scenario} fails despite caught errors without dispatching native transport`, async () => {
      const result = await run(scenario);
      expect(result.calls.length, result.output).toBeGreaterThan(0);
      expect(result.calls.flat(), result.output).toEqual([]);
      expect(result.code).not.toBe(0);
      expect(result.output).toContain("Offline test guard");
      expect(result.output).toContain(
        scenario === "curl-forms" ? "curl" : "escape.example.invalid",
      );
      if (scenario === "mock-files")
        expect(result.output).toContain("(pass) restore mocks in another file");
    });
  }
  test("a guarded child reuses its test process's guard directory, so one killed with SIGKILL leaves nothing behind", async () => {
    const temp = mkdtempSync(join(tmpdir(), "network-guard-tmp-"));
    try {
      const result = await run("guard-dir-descendants", "direct", ROOT, { TMPDIR: temp });
      const report = /GUARD_DIRS=(\{[^\n]*\})/.exec(result.output);
      expect(report, result.output).not.toBeNull();
      const seen = JSON.parse(report![1]!) as {
        own: string;
        children: unknown[];
        own_after: boolean;
      };
      expect(seen.own.startsWith(`${temp}/`), seen.own).toBe(true);
      // Inherited or replaced environment, killed or not: one directory, the test process's own.
      expect(seen.children).toEqual([
        { dir: seen.own, signal: "SIGKILL", exit: null },
        { dir: seen.own, signal: "SIGKILL", exit: null },
        { dir: seen.own, signal: null, exit: 0 },
      ]);
      // A child that ends normally leaves it to its maker, which removed it when it ended.
      expect(seen.own_after).toBe(true);
      expect(readdirSync(temp).filter((name) => name.startsWith("brain-test-guard-"))).toEqual([]);
      expect(result.code, result.output).toBe(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  test("a test process started with the host's Google settings holds none of them, nor do its Bun and shell children, while an ordinary variable reaches all three", async () => {
    const planted = {
      BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google",
      BRAIN_UI_GOOGLE_TOKEN_KEY: "suitors-feast-suitors-feast-suitors-feast",
      BRAIN_GOOGLE_LEDGER: "/srv/ithaca/google-ledger.sqlite",
      BRAIN_GOOGLE_HOME: "/srv/ithaca/standalone",
      ODYSSEUS_VOYAGE: "ithaca",
    };
    const result = await run("google-host-environment", "direct", ROOT, planted);
    const report = /GOOGLE_HOST_ENV=(\{[^\n]*\})/.exec(result.output);
    expect(report, result.output).not.toBeNull();
    expect(JSON.parse(report![1]!), "HOST_GOOGLE_SETTINGS_DROPPED_ORDINARY_KEPT").toEqual({
      own: ["ODYSSEUS_VOYAGE"],
      bun: ["ODYSSEUS_VOYAGE"],
      shell: ["ODYSSEUS_VOYAGE"],
    });
    expect(result.code, result.output).toBe(0);
  });
  test("a Bun child that reads host settings from a dotenv file (a .env with forged notes, --env-file, BUN_OPTIONS, under bun run) holds none of them; what the test passed survives where the wrapper recorded it; a Bun a shell starts reads no .env", async () => {
    const result = await run("dotenv-descendants");
    const report = /DOTENV_CHILDREN=(\{[^\n]*\})/.exec(result.output);
    expect(report, result.output).not.toBeNull();
    const seen = JSON.parse(report![1]!) as {
      guard: string;
      children: Record<string, Record<string, string | null>>;
    };
    const guardXdg = (kind: string) => join(seen.guard, "xdg", kind);
    const none = {
      BRAIN_UI_GOOGLE_HOME: null,
      BRAIN_UI_GOOGLE_TOKEN_KEY: null,
      BRAIN_GOOGLE_LEDGER: null,
      APIFY_TOKEN: null,
      BRAIN_TEST_GUARD_CHOSEN_ENV: null,
    };
    const chosen = {
      BRAIN_GOOGLE_HOME: "/odysseus/synthetic-standalone-home",
      XDG_DATA_HOME: "/odysseus/xdg-data",
    };
    expect(Object.keys(seen.children).sort(), result.output).toEqual([
      "bun-eval",
      "bun-option-script-unguarded",
      "bun-options",
      "bun-run",
      "bun-run-dotenv",
      "bun-run-unguarded",
      "bun-script-unguarded",
      "bun-shell-unguarded",
      "bun-test",
      "env-file",
      "node-shell-unguarded",
      "shell",
      "shell-unguarded",
    ]);
    // Started by the wrapper in a directory holding a .env: it reads none of it, and keeps what the test passed.
    for (const label of ["bun-eval", "bun-test"]) {
      expect(seen.children[label], `WRAPPER_STARTED_CHILD_READS_NO_DOTENV: ${label}`).toEqual({
        ...none,
        ...chosen,
        XDG_CONFIG_HOME: null,
        ODYSSEUS_DOTENV: null,
      });
    }
    // Started by a shell there with no preload, so no guard runs in it (#4489): BUN_OPTIONS keeps the .env out.
    for (const label of ["shell-unguarded", "node-shell-unguarded", "bun-shell-unguarded"]) {
      expect(seen.children[label], `SHELL_STARTED_BUN_READS_NO_DOTENV: ${label}`).toEqual({
        ...none,
        ...chosen,
        XDG_CONFIG_HOME: null,
        ODYSSEUS_DOTENV: null,
      });
    }
    // Started by bun run's package script, which runs no preload: with the guard's preload or without, it reads no .env.
    expect(seen.children["bun-run"], "BUN_RUN_SCRIPT_READS_NO_DOTENV").toEqual({
      ...none,
      ...chosen,
      XDG_CONFIG_HOME: null,
      ODYSSEUS_DOTENV: null,
    });
    for (const label of [
      "bun-run-unguarded",
      "bun-script-unguarded",
      "bun-option-script-unguarded",
    ]) {
      expect(seen.children[label], `UNGUARDED_BUN_RUN_SCRIPT_READS_NO_DOTENV: ${label}`).toEqual({
        ...none,
        ...chosen,
        XDG_CONFIG_HOME: null,
        ODYSSEUS_DOTENV: null,
        BRAIN_TEST_GUARD_CHOSEN_ENV: expect.any(String),
      });
    }
    // An env file the wrapper cannot switch off, and a script that empties BUN_OPTIONS so its Bun reads the .env: what
    // the file supplied is dropped or repointed, and what the test passed comes back from the wrapper's record.
    for (const label of ["env-file", "bun-options", "bun-run-dotenv"]) {
      expect(seen.children[label], `DOTENV_SUPPLIED_HOST_SETTINGS_DROPPED: ${label}`).toEqual({
        ...none,
        ...chosen,
        XDG_CONFIG_HOME: guardXdg("config"),
        ODYSSEUS_DOTENV: "loaded",
      });
    }
    // Through a shell that empties BUN_OPTIONS, with notes forged in the .env (one by expanding $BRAIN_TEST_GUARD_DIR, one naming a file a guard did not write):
    // nothing is taken back, so the test's own values go too and every XDG base is the guard's.
    expect(seen.children.shell, "SHELL_STARTED_CHILD_TAKES_BACK_NOTHING").toEqual({
      ...none,
      BRAIN_GOOGLE_HOME: null,
      XDG_CONFIG_HOME: guardXdg("config"),
      XDG_DATA_HOME: guardXdg("data"),
      ODYSSEUS_DOTENV: "loaded",
    });
    expect(result.code, result.output).toBe(0);
  });
  test("BUN_OPTIONS gains --no-env-file, and text that only looks like the flag does not stop it", () => {
    expect(testBunOptions({}).BUN_OPTIONS, "SET_WHEN_ABSENT").toBe("--no-env-file");
    expect(testBunOptions({ BUN_OPTIONS: "--no-env-file" }).BUN_OPTIONS, "NOT_TWICE_ALONE").toBe(
      "--no-env-file",
    );
    expect(testBunOptions({ BUN_OPTIONS: "--smol" }).BUN_OPTIONS, "APPENDED").toBe(
      "--smol --no-env-file",
    );
    // Inside a quoted value, or as another option's argument, the text is not the flag; Bun takes the flag twice.
    for (const options of [
      '--define process.env.ODYSSEUS=" --no-env-file "',
      "--title --no-env-file",
      "--smol --no-env-file",
    ]) {
      expect(
        testBunOptions({ BUN_OPTIONS: options }).BUN_OPTIONS,
        `LOOKALIKE_IS_NOT_THE_FLAG: ${options}`,
      ).toBe(`${options} --no-env-file`);
    }
  });
  test("Bun.$ keeps a copy of its default environment, as Bun does, and adds only --no-env-file", async () => {
    const defaults: Record<string, string> = {
      PATH: process.env.PATH!,
      ODYSSEUS_HOMEWARD: "before",
    };
    Bun.$.env(defaults);
    try {
      defaults.ODYSSEUS_HOMEWARD = "after";
      const seen = JSON.parse(
        await Bun.$`${process.execPath} -e ${"console.log(JSON.stringify([process.env.ODYSSEUS_HOMEWARD, process.env.BUN_OPTIONS]))"}`.text(),
      );
      expect(seen, "DEFAULTS_ARE_A_COPY").toEqual(["before", "--no-env-file"]);
    } finally {
      Bun.$.env(undefined);
    }
  });
  for (const scenario of [
    "local-sockets",
    "local-tls",
    "local",
    "local-unix",
    "manual",
    "redirect-error",
  ]) {
    test(`${scenario} retains real loopback fixture behavior`, async () => {
      const result = await run(scenario);
      expect(result.calls.length).toBeGreaterThan(0);
      expect(result.calls.flat()).toEqual([]);
      expect(result.code, result.output).toBe(0);
    });
  }
  for (const scenario of ["child-async", "child-object", "child-sync", "child-test"]) {
    test(`${scenario} propagates the guard with a replaced environment and cwd`, async () => {
      const result = await run(scenario);
      expect(result.calls.length, result.output).toBe(2);
      expect(result.calls.flat()).toEqual([]);
      expect(result.output).toContain("Offline test guard");
      // The child fails, and its parent asserts that failure as test evidence.
      expect(result.code, result.output).toBe(0);
    });
  }

  test("intentional measurement clients capture 410/403 outside test mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "network-measurement-"));
    try {
      const script = join(dir, "measure.ts");
      const probeRuntime = join(dir, "probe-runtime");
      symlinkSync(process.execPath, probeRuntime);
      writeFileSync(
        script,
        `
        if (globalThis.fetch.name === "offlineFetch") throw new Error("guard loaded outside tests");
        const calls = [];
        globalThis.fetch = async (input) => {
          const url = input instanceof Request ? input.url : String(input);
          calls.push(url);
          return new Response("fixture response", { status: url.endsWith("/gone") ? 410 : 403 });
        };
        const { TeeingClient } = await import(${JSON.stringify(join(ROOT, "packages/module-jobs/scripts/measure-boards.ts"))});
        const client = new TeeingClient({ respectRobots: false, defaultDelayMs: 0 });
        for (const path of ["gone", "denied"]) await client.getText("https://measurement.example.invalid/" + path, { retries: 0 }).catch(() => {});
        console.log(JSON.stringify({ calls, captures: client.captures }));
      `,
      );
      const child = spawn(probeRuntime, [script], {
        cwd: ROOT,
        env: { PATH: process.env.PATH! },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let error = "";
      child.stdout.on("data", (data) => {
        output += data;
      });
      child.stderr.on("data", (data) => {
        error += data;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      expect(code, error).toBe(0);
      const result = JSON.parse(output);
      expect(result.calls).toHaveLength(2);
      expect(
        result.captures.map((capture: { status: number; body: string }) => [
          capture.status,
          capture.body,
        ]),
      ).toEqual([
        [410, "fixture response"],
        [403, "fixture response"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const entry of ["targeted", "full", "experiments"] as const) {
    test(`${entry} repository test entry point loads the guard`, async () => {
      const result = await run("partial", entry);
      expect(result.calls.length, result.output).toBeGreaterThan(0);
      expect(result.calls.flat()).toEqual([]);
      expect(result.output).toContain("Offline test guard");
      expect(result.code).not.toBe(0);
    });
  }
});

describe("the guard's directory", () => {
  test("a descendant's guard reuses the directory its test process made, and only the maker removes it", () => {
    const parent = mkdtempSync(join(tmpdir(), "network-guard-dir-"));
    try {
      const made = isolateHostEnvironment(
        { BRAIN_UI_GOOGLE_TOKEN_KEY: "suitors-feast-suitors-feast-suitors-feast" },
        parent,
      );
      const env: Record<string, string | undefined> = {
        BRAIN_TEST_GUARD_DIR: made.dir,
        BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google",
      };
      const reused = isolateHostEnvironment(env, parent);
      expect(reused.dir).toBe(made.dir);
      expect(env).toEqual({ BRAIN_TEST_GUARD_DIR: made.dir });
      reused.dispose();
      expect(existsSync(made.dir)).toBe(true);
      made.dispose();
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("the guard's host-only names are exactly ui-sdk's, so a name the product withholds from every child no test process inherits", () => {
    expect(
      {
        names: [...GUARD_HOST_ONLY_ENV].sort(),
        prefixes: [...GUARD_HOST_ONLY_ENV_PREFIXES].sort(),
      },
      "GUARD_HOST_ONLY_EQUALS_UI_SDK",
    ).toEqual({
      names: [...HOST_ONLY_SECRET_ENV].sort(),
      prefixes: [...HOST_ONLY_ENV_PREFIXES].sort(),
    });
  });

  test("the test process drops every host-only name and points each XDG base it inherited at an empty directory of its own; a descendant does too, then takes back what its spawner recorded", () => {
    const parent = mkdtempSync(join(tmpdir(), "network-guard-dir-"));
    try {
      const host: Record<string, string | undefined> = {
        BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google",
        BRAIN_UI_GOOGLE_TOKEN_KEY: "suitors-feast-suitors-feast-suitors-feast",
        BRAIN_GOOGLE_LEDGER: "/srv/ithaca/google-ledger.sqlite",
        BRAIN_UI_GOOGLE_ITHACA: "suitors",
        BRAIN_GOOGLE_HOME: "/srv/ithaca/standalone",
        APIFY_TOKEN: "apify-suitor",
        XDG_CONFIG_HOME: "/srv/ithaca/xdg-config",
        XDG_DATA_HOME: "/srv/ithaca/xdg-data",
        ODYSSEUS_VOYAGE: "ithaca",
      };
      const made = isolateHostEnvironment(host, parent);
      expect(host, "HOST_ONLY_DROPPED_XDG_REPOINTED_ORDINARY_KEPT").toEqual({
        XDG_CONFIG_HOME: made.xdg.XDG_CONFIG_HOME,
        XDG_DATA_HOME: made.xdg.XDG_DATA_HOME,
        ODYSSEUS_VOYAGE: "ithaca",
        BRAIN_TEST_GUARD_DIR: made.dir,
      });
      // The standalone `brain google` home resolves under the guard's empty data base, never the host's.
      expect(
        join(host.XDG_DATA_HOME!, "brain/google").startsWith(`${made.dir}/`),
        "STANDALONE_HOME_UNDER_THE_GUARD",
      ).toBe(true);
      expect([(statSync(made.dir).mode & 0o777).toString(8)], "GUARD_DIRECTORY_PRIVATE").toEqual([
        "700",
      ]);
      for (const dir of Object.values(made.xdg)) {
        expect(dir.startsWith(`${made.dir}/`), dir).toBe(true);
        expect([readdirSync(dir), (statSync(dir).mode & 0o777).toString(8)], dir).toEqual([
          [],
          "700",
        ]);
      }
      // A descendant drops and repoints as its maker does: what it holds may have come from a dotenv file.
      const read: Record<string, string | undefined> = {
        BRAIN_TEST_GUARD_DIR: made.dir,
        BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google",
        XDG_CONFIG_HOME: "/srv/ithaca/xdg-config",
      };
      isolateHostEnvironment(read, parent).dispose();
      expect(read, "DESCENDANT_DROPS_AND_REPOINTS").toEqual({
        BRAIN_TEST_GUARD_DIR: made.dir,
        XDG_CONFIG_HOME: made.xdg.XDG_CONFIG_HOME,
      });
      // What the spawn wrapper recorded for it comes back, over what a dotenv file set; only those names.
      const given = {
        BRAIN_TEST_GUARD_DIR: made.dir,
        BRAIN_UI_GOOGLE_HOME: "/odysseus/google",
        XDG_CONFIG_HOME: "/odysseus/config",
        ODYSSEUS_VOYAGE: "ithaca",
      };
      const recorded = recordChosenEnv(given, made.dir)!;
      expect(
        [dirname(recorded), (statSync(recorded).mode & 0o777).toString(8)],
        "RECORD_IN_THE_GUARD_DIRECTORY",
      ).toEqual([join(made.dir, "chosen"), "600"]);
      const restored: Record<string, string | undefined> = {
        ...given,
        BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google",
        APIFY_TOKEN: "apify-suitor",
        BRAIN_TEST_GUARD_CHOSEN_ENV: recorded,
      };
      isolateHostEnvironment(restored, parent).dispose();
      expect(restored, "DESCENDANT_TAKES_BACK_WHAT_ITS_SPAWNER_CHOSE").toEqual({
        BRAIN_TEST_GUARD_DIR: made.dir,
        BRAIN_UI_GOOGLE_HOME: "/odysseus/google",
        XDG_CONFIG_HOME: "/odysseus/config",
        ODYSSEUS_VOYAGE: "ithaca",
      });
      expect(
        recordChosenEnv({ BRAIN_TEST_GUARD_DIR: made.dir, ODYSSEUS_VOYAGE: "ithaca" }, made.dir),
        "NOTHING_TO_RECORD",
      ).toBeUndefined();
      // A path naming anything but a file the wrapper wrote takes nothing back.
      const chosenDir = join(made.dir, "chosen");
      // An XDG base already at the guard's own directory needs no record. Where the guard directory cannot be
      // written, as in a sandbox that mounts it read-only, the spawn gets no record rather than an error. A file
      // in the directory's place fails every write, root's included.
      expect(
        recordChosenEnv(
          {
            BRAIN_TEST_GUARD_DIR: made.dir,
            XDG_CONFIG_HOME: made.xdg.XDG_CONFIG_HOME,
            ODYSSEUS_VOYAGE: "ithaca",
          },
          made.dir,
        ),
        "THE_GUARDS_OWN_BASE_IS_NOT_RECORDED",
      ).toBeUndefined();
      const aside = `${chosenDir}-aside`;
      renameSync(chosenDir, aside);
      writeFileSync(chosenDir, "");
      try {
        let unwritable: string | undefined = "not called";
        expect(() => {
          unwritable = recordChosenEnv(given, made.dir);
        }, "AN_UNWRITABLE_GUARD_DIRECTORY_REFUSES_NO_SPAWN").not.toThrow();
        expect(unwritable, "AN_UNWRITABLE_GUARD_DIRECTORY_RECORDS_NOTHING").toBeUndefined();
      } finally {
        rmSync(chosenDir, { force: true });
        renameSync(aside, chosenDir);
      }
      const outside = join(parent, "forged.json");
      writeFileSync(outside, JSON.stringify({ BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google" }), {
        mode: 0o600,
      });
      const linked = join(chosenDir, "linked.json");
      symlinkSync(outside, linked);
      const open = join(chosenDir, "open.json");
      writeFileSync(open, JSON.stringify({ BRAIN_UI_GOOGLE_HOME: "/srv/ithaca/google" }), {
        mode: 0o644,
      });
      chmodSync(open, 0o644);
      const named = join(chosenDir, "named.json");
      writeFileSync(
        named,
        JSON.stringify({ BRAIN_TEST_GUARD_DIR: "/srv/ithaca/guard", PATH: "/srv/ithaca/bin" }),
        { mode: 0o600 },
      );
      for (const [label, path] of [
        ["outside the guard", outside],
        ["a symlink", linked],
        ["readable by others", open],
        ["through ..", `${chosenDir}/../chosen/${basename(recorded)}`],
        ["not a host-only name or XDG base", named],
      ] as const) {
        const forged: Record<string, string | undefined> = {
          BRAIN_TEST_GUARD_DIR: made.dir,
          BRAIN_TEST_GUARD_CHOSEN_ENV: path,
        };
        isolateHostEnvironment(forged, parent).dispose();
        expect(forged, `FORGED_RECORD_TAKES_NOTHING_BACK: ${label}`).toEqual({
          BRAIN_TEST_GUARD_DIR: made.dir,
        });
      }
      // Nor does a record the wrapper wrote, once the directory holding it is open to others.
      chmodSync(chosenDir, 0o755);
      const opened: Record<string, string | undefined> = {
        BRAIN_TEST_GUARD_DIR: made.dir,
        BRAIN_TEST_GUARD_CHOSEN_ENV: recorded,
      };
      isolateHostEnvironment(opened, parent).dispose();
      chmodSync(chosenDir, 0o700);
      expect(opened, "OPEN_RECORD_DIRECTORY_TAKES_NOTHING_BACK").toEqual({
        BRAIN_TEST_GUARD_DIR: made.dir,
      });
      rmSync(outside);
      made.dispose();
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("a BRAIN_TEST_GUARD_DIR the guard did not make is never reused, however like one it looks", () => {
    const parent = mkdtempSync(join(tmpdir(), "network-guard-dir-"));
    try {
      const made = isolateHostEnvironment({}, parent);
      const marker = readFileSync(join(made.dir, "guard"), "utf8");
      // The guard's layout, `<dir>/guard`, with one thing changed.
      const forge = (prefix: string, text: string | null, mode = 0o700) => {
        const dir = mkdtempSync(join(parent, prefix));
        if (text !== null) writeFileSync(join(dir, "guard"), text, { mode: 0o600 });
        chmodSync(dir, mode);
        return dir;
      };
      const linked = join(parent, "brain-test-guard-Linked");
      symlinkSync(made.dir, linked);
      const cases: [string, string][] = [
        ["no marker", forge("brain-test-guard-", null)],
        ["another marker", forge("brain-test-guard-", "brain-kit offline test guard\n")],
        ["another place", forge("ithaca-guard-", marker)],
        ["a directory others can read", forge("brain-test-guard-", marker, 0o750)],
        ["a symlink to a guard's directory", linked],
        ["a maintainer's directory", "/srv/ithaca/guard"],
      ];
      for (const [label, dir] of cases) {
        const env: Record<string, string | undefined> = { BRAIN_TEST_GUARD_DIR: dir };
        const got = isolateHostEnvironment(env, parent);
        expect(got.dir, label).not.toBe(dir);
        expect(env.BRAIN_TEST_GUARD_DIR, label).toBe(got.dir);
        got.dispose();
      }
      made.dispose();
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});
