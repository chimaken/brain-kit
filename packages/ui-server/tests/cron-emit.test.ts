import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

import { SUBPROCESS_ENV } from "@schlessera/brain-ui-sdk/internal";

import { resolveCronConfig } from "../src/config/env";
import {
  CRON_ENV_EXCLUSIONS,
  CRON_ENV_NAMES,
  emitCrontab,
  emitEnvironment,
  TRUSTED_JOB_NAMES,
  type BrainModuleListPayload,
  type EmitCrontabOptions,
} from "../src/cron/emit";

const FIXTURES = join(import.meta.dir, "fixtures", "cron");
const CRON_ENV_ORDER = [
  "PATH",
  "BRAIN_PATH",
  "BRAIN_ROOT",
  "TZ",
  "XDG_BIN_HOME",
  "DB_PATH",
  "BRAIN_RERANK_MODE",
  "SCRAPE_CHROME_URL",
  "CHROME_CDP_URL",
  "SCRAPE_CHROME_PATH",
  "SCRAPE_CHROME_NO_SANDBOX",
  "SCRAPE_USER_AGENT",
  "SCRAPE_RESPECT_ROBOTS",
  "GEMINI_API_KEY",
  "GEMINI_BASE_URL",
  "TYPESAFE_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "GITHUB_TOKEN",
  "BRAIN_UI_SYNC_GITHUB_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "BRAIN_UI_PRICING_DISCOVERY",
  "BRAIN_UI_PRICING_TTL_HOURS",
] as const;

const HISTORICAL_OPTIONS = {
  wrapperCommand: "bun /opt/brain-ui/server/scripts/cron-run.ts",
  digestCommand: "bun /opt/brain-ui/server/scripts/brain-digest.ts",
  pathLine:
    "PATH=/root/.local/bin:/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  user: "root",
  legacyScraperPresent: false,
} satisfies Omit<EmitCrontabOptions, "modules">;

function jsonFixture(name: string): BrainModuleListPayload | null {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as BrainModuleListPayload | null;
}

function render(
  modules: BrainModuleListPayload | null,
  overrides: Partial<Omit<EmitCrontabOptions, "modules">> = {},
): string {
  return emitCrontab({ modules, ...HISTORICAL_OPTIONS, ...overrides });
}

describe("emitCrontab", () => {
  // With the weekly hygiene job opted out, the crontab is exactly what the
  // deployment shell emitted before the job existed, except that every line
  // starts outside the brain (#1648): the runner is a Bun process, and the
  // brain's `bunfig.toml` and `.env` must never load into it.
  test("is byte-equal to the historical bash output, started outside the brain", () => {
    expect(render(jsonFixture("valid-multi-module.json"), { hygiene: false })).toBe(
      readFileSync(join(FIXTURES, "historical.crontab"), "utf8"),
    );
  });

  test("renders the production cutover with both bin subcommands by absolute path", () => {
    const bin = "/opt/brain-ui/server/node_modules/.bin/brain-ui-cron";
    expect(
      render(jsonFixture("valid-multi-module.json"), {
        wrapperCommand: `${bin} run`,
        digestCommand: `${bin} digest`,
        subprocessEnvExtraNames: ["CUSTOM_CRON_TOKEN"],
      }),
    ).toBe(readFileSync(join(FIXTURES, "production-cutover.crontab"), "utf8"));
  });

  test("drops every entry from a module whose name has a trailing newline", () => {
    const output = render(jsonFixture("module-name-trailing-newline.json"), {
      legacyScraperPresent: true,
    });
    expect(output).not.toContain("jobs-scrape");
    expect(output).not.toContain("scripts/jobs/scrape-all.ts");
    expect(output).toContain("finance-remind -- brain finance reminders");
    expect(output.match(/brain-finance-remind/g)).toHaveLength(1);
  });

  test("drops a command with a smuggled second line and keeps its valid sibling", () => {
    const output = render(jsonFixture("command-smuggled-newline.json"));
    expect(output).not.toContain("jobs-scrape");
    expect(output).not.toContain("0 6 25 12 0 root brain maintain");
    expect(output).toContain("jobs-score -- brain jobs score");
    expect(output.match(/brain-jobs-score/g)).toHaveLength(1);
  });

  test("an empty module list emits neither an unavailable note nor module jobs", () => {
    const output = render(jsonFixture("empty.json"));
    expect(output).not.toContain("module list unavailable");
    expect(output).not.toContain("scripts/jobs/scrape-all.ts");
    expect(output).toEndWith("when exposed)\n\n");
  });

  test("keeps the standalone scraper fallback when no enabled module exposes jobs", () => {
    const output = render(jsonFixture("no-jobs.json"), { legacyScraperPresent: true });
    expect(output).toContain("finance-remind -- brain finance reminders");
    expect(output).toContain(
      "jobs -- bun scripts/jobs/scrape-all.ts --api-only 2>&1 | logger -t brain-jobs",
    );
  });

  test("reports an unavailable CLI and still uses the legacy fallback when present", () => {
    const output = render(jsonFixture("unavailable.json"), { legacyScraperPresent: true });
    expect(output).toContain("# (brain module list unavailable — module cron skipped)");
    expect(output).toContain("bun scripts/jobs/scrape-all.ts --api-only");
  });

  test("re-validates cron name, schedule, and command independently", () => {
    const base = jsonFixture("valid-multi-module.json");
    if (!base) throw new Error("valid fixture unexpectedly null");
    const valid = base.enabled[0].cron[0];
    const modules: BrainModuleListPayload = {
      enabled: [
        {
          ...base.enabled[0],
          cron: [
            { ...valid, name: "bad\n" },
            { ...valid, name: "bad-schedule", schedule: "0 6 * * *\n" },
            { ...valid, name: "bad-command", command: "jobs scrape; reboot" },
            { ...valid, name: "kept", command: "jobs scrape" },
          ],
        },
      ],
      available: [],
    };
    const output = render(modules);
    expect(output).not.toContain("jobs-bad ");
    expect(output).not.toContain("jobs-bad-schedule");
    expect(output).not.toContain("jobs-bad-command");
    expect(output).toContain("jobs-kept -- brain jobs scrape");
  });

  test("rejects a newline in trusted deployment parameters", () => {
    expect(() =>
      render(jsonFixture("empty.json"), { user: "root\n* * * * * root reboot" }),
    ).toThrow("user must be a single line");
  });

  test("carries validated escape-hatch names into every generated wrapper call", () => {
    const output = render(jsonFixture("valid-multi-module.json"), {
      subprocessEnvExtraNames: [" CUSTOM_CRON_TOKEN ", "bad-name", "CUSTOM_CRON_TOKEN"],
      legacyScraperPresent: true,
    });

    expect(output).toContain(
      "brain-ui/server/scripts/cron-run.ts --subprocess-env-extra CUSTOM_CRON_TOKEN sync --",
    );
    expect(output).toContain(
      "brain-ui/server/scripts/cron-run.ts --subprocess-env-extra CUSTOM_CRON_TOKEN jobs-scrape --",
    );
    expect(output).not.toContain("bad-name");

    const legacyOutput = render(jsonFixture("no-jobs.json"), {
      subprocessEnvExtraNames: ["CUSTOM_CRON_TOKEN"],
      legacyScraperPresent: true,
    });
    expect(legacyOutput).toContain(
      "brain-ui/server/scripts/cron-run.ts --subprocess-env-extra CUSTOM_CRON_TOKEN jobs --",
    );
  });
});

describe("the weekly hygiene job", () => {
  const HYGIENE_LINE =
    "0 6 * * 1 root cd / && bun /opt/brain-ui/server/scripts/cron-run.ts hygiene -- " +
    "brain hygiene reconcile 2>&1 | logger -t brain-hygiene";

  test("is scheduled by default, through the wrapper, beside the other base jobs", () => {
    const lines = render(jsonFixture("valid-multi-module.json")).split("\n");
    expect(lines).toContain(HYGIENE_LINE);
    // A base job: after the digest, before the module jobs.
    expect(lines.indexOf(HYGIENE_LINE)).toBe(lines.findIndex((l) => l.includes(" digest -- ")) + 1);
    expect(lines.indexOf(HYGIENE_LINE)).toBeLessThan(
      lines.indexOf("# Module jobs (from enabled modules' cron manifests, when exposed)"),
    );
  });

  test("is left out when opted out", () => {
    const output = render(jsonFixture("valid-multi-module.json"), { hygiene: false });
    expect(output).not.toContain("hygiene");
    expect(output).toContain(" maintain -- brain maintain");
  });

  test("carries the escape-hatch names like every other wrapped job", () => {
    const output = render(jsonFixture("empty.json"), {
      subprocessEnvExtraNames: ["CUSTOM_CRON_TOKEN"],
    });
    expect(output).toContain(
      "cron-run.ts --subprocess-env-extra CUSTOM_CRON_TOKEN hygiene -- brain hygiene reconcile",
    );
  });

  test("is never a trusted job, so it cannot run unwrapped (#81)", () => {
    expect([...TRUSTED_JOB_NAMES]).not.toContain("hygiene");
  });

  test("BRAIN_UI_CRON_HYGIENE turns it off with a false token, and it is on otherwise", () => {
    expect(resolveCronConfig({}).hygiene).toBe(true);
    for (const value of ["0", "false", "off", "no", " OFF "]) {
      expect({
        value,
        hygiene: resolveCronConfig({ BRAIN_UI_CRON_HYGIENE: value }).hygiene,
      }).toEqual({ value, hygiene: false });
    }
    expect(resolveCronConfig({ BRAIN_UI_CRON_HYGIENE: "on" }).hygiene).toBe(true);
  });
});

describe("the separate propagation prepass", () => {
  test("requires operator opt-in and remains a wrapped, untrusted job", () => {
    expect(resolveCronConfig({}).propagation).toBe(false);
    expect(resolveCronConfig({ BRAIN_UI_CRON_PROPAGATION: "on" }).propagation).toBe(true);
    expect(render(jsonFixture("empty.json"))).not.toContain("hygiene-propagation");
    const output = render(jsonFixture("empty.json"), { propagation: true });
    expect(output).toContain(
      "45 5 * * * root cd / && bun /opt/brain-ui/server/scripts/cron-run.ts hygiene-propagation -- brain hygiene propagation --json",
    );
    expect(output).toContain(" hygiene -- brain hygiene reconcile");
    expect([...TRUSTED_JOB_NAMES]).not.toContain("hygiene-propagation");
  });
});

describe("emitEnvironment", () => {
  test("derives the scheduled-job names, in fixed order, from the cron audience", () => {
    expect(CRON_ENV_NAMES).toEqual([...CRON_ENV_ORDER]);

    // The SET comes from the SDK; the ORDER is the emitter's own, so compare
    // the audience as a set. A variable joining or leaving the audience
    // without being accounted for makes CRON_ENV_NAMES throw at module load.
    const cronAudience = Object.entries(SUBPROCESS_ENV)
      .filter(([, audiences]) => (audiences as readonly string[]).includes("cron"))
      .map(([name]) => name);
    expect([...cronAudience].sort()).toEqual([...CRON_ENV_ORDER, "NODE_ENV"].sort());
    expect(SUBPROCESS_ENV.NODE_ENV).toContain("cron");
    expect([...CRON_ENV_EXCLUSIONS]).toContain("NODE_ENV");
    expect(CRON_ENV_NAMES).not.toContain("NODE_ENV");
  });

  test("emits set values in fixed order and excludes unrelated values", () => {
    const env = Object.fromEntries(CRON_ENV_ORDER.map((name) => [name, `value-for-${name}`]));
    env.NODE_ENV = "production";
    env.ANTHROPIC_API_KEY = "must-not-be-forwarded";
    env.UNRELATED = "must-not-be-forwarded";

    expect(emitEnvironment(env)).toBe(
      `${CRON_ENV_ORDER.map((name) => `${name}="value-for-${name}"`).join("\n")}\n`,
    );
  });

  test("appends validated operator extras without forwarding the hatch variable", () => {
    expect(
      emitEnvironment(
        {
          PATH: "/usr/bin",
          CUSTOM_CRON_TOKEN: "custom",
          BRAIN_UI_SUBPROCESS_ENV_EXTRA: "CUSTOM_CRON_TOKEN",
          UNRELATED: "must-not-pass",
        },
        ["CUSTOM_CRON_TOKEN", "CUSTOM_CRON_TOKEN", "bad-name"],
      ),
    ).toBe('PATH="/usr/bin"\nCUSTOM_CRON_TOKEN="custom"\n');
  });

  test("omits unset and empty variables like the shell loop", () => {
    expect(
      emitEnvironment({
        PATH: "/usr/bin",
        BRAIN_PATH: "",
        TZ: undefined,
      }),
    ).toBe('PATH="/usr/bin"\n');
  });

  // Only the label enters the title: Bun 1.3.14 emits invalid JUnit XML
  // when a title contains the runtime NUL from an unsafe input (#639).
  test.each([
    ["quote", 'quote"breakout'],
    ["newline", "line-one\nSMUGGLED=value"],
    ["carriage return", "carriage\rreturn"],
    ["backslash", "trailing\\"],
    ["NUL", "nul\0byte"],
  ])("rejects an unsafe %s value", (label, value) => {
    expect(() => emitEnvironment({ GITHUB_TOKEN: value })).toThrow(
      "cannot emit unsafe /etc/environment value for GITHUB_TOKEN",
    );
    if (label === "NUL") {
      expect(value.length).toBeGreaterThan(0);
      expect(value).toContain("\0");
    }
  });
});

describe("the cron runner's control environment", () => {
  test("carries the exec wrapper, so the boundary does not stop at the crontab", () => {
    // /etc/environment is how the runner gets an environment at all. Without
    // this the wrapper is configured for the server and silently absent for
    // every scheduled job.
    const emitted = emitEnvironment({
      PATH: "/usr/bin",
      BRAIN_UI_EXEC_WRAPPER: "/opt/run-as-agent",
      BRAIN_UI_EXEC_KILLER: "/opt/kill-agent-group",
    });
    expect(emitted).toContain('BRAIN_UI_EXEC_WRAPPER="/opt/run-as-agent"');
    expect(emitted).toContain('BRAIN_UI_EXEC_KILLER="/opt/kill-agent-group"');
  });

  test("emits nothing new when no wrapper is configured", () => {
    // The goldens above are byte-exact; an unset wrapper must not move them.
    expect(emitEnvironment({ PATH: "/usr/bin" })).toBe('PATH="/usr/bin"\n');
  });
});
