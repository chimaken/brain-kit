/**
 * Standalone `brain google gmail` writes (#4213): modify and draft create over
 * the MCP write tools under `google.standalone.reversible: allow`, with the
 * inverse in the private ledger before Google is called; a draft update
 * escalates and refuses; send and trash are irreversible, so they refuse at the
 * decision before any credential, ledger or request (#4214), and draft delete
 * is no command, since it left the v1 catalog.
 * The `--json` envelopes are the contract. Offline: the fake MCP server.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeGoogleTokenFile } from "@schlessera/brain-common/internal/google-token";
import { makeTempBrain, cleanup, runCli } from "./cli-harness.js";
import { runCliInProcess } from "./cli-in-process-runner.ts";
import { googleCommandDeps } from "../src/cli/commands/google.ts";
import { createStandaloneGoogle } from "../src/lib/google/standalone.ts";
import { tryLock } from "../src/lib/compute/lock.ts";
import { fakeMcp, prompt } from "../../common/tests/support/google-mcp.ts";
import {
  BOW,
  HALL,
  LOOM,
  SWINE,
  ithacaMailbox,
} from "../../common/tests/support/google-mcp-mailbox.ts";
import {
  googlePolicy,
  fakeTokenFetch,
  GOOGLE_TEST_KEY,
  GOOGLE_TEST_RECORD,
  GOOGLE_TEST_SCOPES,
  GOOGLE_TEST_WRITE_RECORD,
  GOOGLE_TEST_WRITE_SCOPES,
} from "./support/google.ts";
import { GOOGLE_TOKEN_FILE } from "@schlessera/brain-common/internal/google-token";

const disposals: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposals.splice(0).reverse()) await dispose();
});
const ALLOW = "  modes: { reversible: allow }\n  standalone: { reversible: allow }\n";

test("google standalone draft delete is no command: it left the v1 catalog (#4214)", async () => {
  const brain = makeTempBrain();
  disposals.push(() => cleanup(brain));
  const ledger = join(brain, "unopened-ledger.sqlite");
  const result = await runCli(
    brain,
    ["google", "gmail", "draft", "delete", "r-1234567890123456789", "--json"],
    { BRAIN_GOOGLE_LEDGER: ledger },
  );
  expect([result.code, result.stdout], "CLI_DRAFT_DELETE_NO_COMMAND").toEqual([1, ""]);
  expect(result.stderr, "CLI_DRAFT_DELETE_USAGE").toContain("draft create|update|reply");
  expect(existsSync(ledger), "CLI_DRAFT_DELETE_NO_STORAGE").toBe(false);
});

/**
 * A connected standalone home, the ledger outside the brain, and the CLI's
 * service on the fake MCP server. Connected with `--write`'s grant unless a
 * test supplies another record.
 */
async function standalone(
  policy = ALLOW,
  onCall?: (name: string) => void,
  record = GOOGLE_TEST_WRITE_RECORD,
) {
  const brain = makeTempBrain();
  disposals.push(() => cleanup(brain));
  const base = mkdtempSync(join(tmpdir(), "brain-google-write-"));
  chmodSync(base, 0o700);
  disposals.push(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "google"),
    ledger = join(base, "ledger", "google.sqlite");
  await Bun.write(join(home, ".keep"), "");
  chmodSync(home, 0o700);
  googlePolicy(brain, policy);
  await writeGoogleTokenFile(home, record, GOOGLE_TEST_KEY);
  const mailbox = ithacaMailbox(),
    fake = fakeMcp({ respond: mailbox.respond, ...(onCall ? { onCall } : {}) });
  disposals.push(() => fake.stop());
  const saved = googleCommandDeps.create;
  googleCommandDeps.create = (root) =>
    createStandaloneGoogle({
      terminal: null,
      root,
      fetch: fake.fetch,
      tokenFetch: fakeTokenFetch,
      env: {
        BRAIN_GOOGLE_HOME: home,
        BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
        BRAIN_GOOGLE_ROOT_UID: String(statSync("/").uid),
        BRAIN_GOOGLE_LEDGER: ledger,
      },
    });
  disposals.push(() => {
    googleCommandDeps.create = saved;
  });
  /** One write, with what it printed to stderr. */
  const runWithStderr = async (...args: string[]) => {
    const result = await runCliInProcess(brain, ["google", "gmail", ...args, "--json"]);
    return {
      code: result.code,
      json: JSON.parse(result.stdout) as Record<string, unknown>,
      stderr: result.stderr,
    };
  };
  const run = async (...args: string[]) => {
    const { code, json } = await runWithStderr(...args);
    return { code, json };
  };
  const inverses = () => {
    if (!existsSync(ledger)) return [];
    const db = new Database(ledger, { readonly: true });
    try {
      return (
        db
          .query("SELECT operation,state,inverse_json FROM standalone_inverses ORDER BY created_at")
          .all() as { operation: string; state: string; inverse_json: string }[]
      ).map((row) => ({
        operation: row.operation,
        state: row.state,
        inverse: JSON.parse(row.inverse_json),
      }));
    } finally {
      db.close();
    }
  };
  const writes = () =>
    fake.requests.filter((request) =>
      ["update_message_labels", "create_draft", "update_draft"].includes(request.params.name ?? ""),
    );
  /** The ledger as committed now: what a kill at this moment leaves on disk. */
  const snapshot = () => {
    const db = new Database(ledger, { readonly: true });
    try {
      return db.serialize();
    } finally {
      db.close();
    }
  };
  /** Puts a snapshot back as the ledger the next run finds. */
  const restore = (committed: Uint8Array) => {
    for (const suffix of ["-wal", "-shm"]) rmSync(`${ledger}${suffix}`, { force: true });
    writeFileSync(ledger, committed);
  };
  /** Removes the ledger, as an owner or a cleanup might while a write runs. */
  const remove = () => {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${ledger}${suffix}`, { force: true });
  };
  /** Every inverse in the ledger outlives its seven days, as when no write runs for that long. */
  const age = () => {
    const day = 86_400_000,
      now = Date.now(),
      db = new Database(ledger);
    try {
      db.query("UPDATE standalone_inverses SET created_at=?, expires_at=?").run(
        now - 8 * day,
        now - day,
      );
    } finally {
      db.close();
    }
  };
  return {
    brain,
    home,
    ledger,
    mailbox,
    fake,
    run,
    runWithStderr,
    inverses,
    writes,
    snapshot,
    restore,
    remove,
    age,
  };
}

test("google standalone modify runs card-less under standalone.reversible allow with its inverse in the ledger before the write", async () => {
  let atWrite: unknown = "no write";
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels") atWrite = s.inverses();
  });
  const result = await s.run("modify", HALL, "--remove", "INBOX");
  // Observed as Google receives the write: the inverse is already committed, still prepared.
  expect(atWrite, "CLI_MODIFY_INVERSE_BEFORE_WRITE").toEqual([
    {
      operation: "gmail.modify",
      state: "prepared",
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
      },
    },
  ]);
  expect(result, "CLI_MODIFY_ENVELOPE").toEqual({
    code: 0,
    json: {
      ok: true,
      operation: "gmail.modify",
      data: { message_ids: [HALL], add_label_ids: [], remove_label_ids: ["INBOX"] },
    },
  });
  expect(s.inverses(), "CLI_MODIFY_INVERSE").toEqual([
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
      },
    },
  ]);
  expect(s.writes().map((request) => request.params.arguments)).toEqual([
    { messageId: HALL, removeLabelIds: ["INBOX"] },
  ]);
});

test("google standalone draft create runs card-less and answers its draft id and fingerprint", async () => {
  const s = await standalone();
  const result = await s.run(
    "draft",
    "create",
    "--to",
    "penelope@example.com",
    "--subject",
    "Ithaca",
    "--body",
    "The ship is ready.",
  );
  const draft = [...s.mailbox.drafts.values()][0]!;
  expect(result, "CLI_DRAFT_CREATE_ENVELOPE").toMatchObject({
    code: 0,
    json: { ok: true, operation: "gmail.draft.save", data: { draft_id: draft.id } },
  });
  expect(Object.keys(result.json.data as object).sort()).toEqual(["draft_id", "fingerprint"]);
  expect((result.json.data as { fingerprint: string }).fingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(s.inverses()).toMatchObject([
    {
      operation: "gmail.draft.save",
      state: "confirmed",
      inverse: { kind: "gmail.draft.delete", created_by_brain_kit: true, result: { id: draft.id } },
    },
  ]);
  expect(s.writes().map((request) => request.params.arguments)).toEqual([
    {
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
      includeSignature: false,
    },
  ]);
});

test("google standalone draft update escalates and refuses before any credential, ledger or request; reply is hosted-only", async () => {
  const s = await standalone();
  // Every open of the token file, observed where the credential is read.
  const token = join(s.home, GOOGLE_TOKEN_FILE),
    open = fs.openSync,
    opened: string[] = [];
  const spy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path) === token) opened.push(String(path));
    return (open as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof fs.openSync);
  disposals.push(() => spy.mockRestore());
  expect(
    await s.run("draft", "update", "r-1234567890123456789", "--body", "The ship sails."),
    "CLI_UPDATE_ESCALATES",
  ).toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.draft.save",
      error: {
        code: "policy_denied",
        reason: "standalone_irreversible",
        message: expect.any(String),
      },
    },
  });
  expect(
    await s.run("draft", "reply", HALL, "--body", "I am coming home."),
    "CLI_REPLY_HOSTED_ONLY",
  ).toMatchObject({
    code: 1,
    json: { ok: false, error: { code: "policy_denied", reason: "standalone_reply_unsupported" } },
  });
  expect(opened, "CLI_UPDATE_NO_CREDENTIAL_READ").toEqual([]);
  expect([s.fake.requests.length, existsSync(s.ledger)], "CLI_UPDATE_NOTHING_OPENED").toEqual([
    0,
    false,
  ]);
  // Control: a write that runs reads the credential where the spy sees it.
  expect(await s.run("modify", HALL, "--remove", "INBOX")).toMatchObject({
    code: 0,
    json: { ok: true },
  });
  expect(opened.length, "CLI_CREDENTIAL_READ_OBSERVED").toBeGreaterThan(0);
});

test("google standalone send and trash refuse at the decision's step 9 before any credential, ledger or request (#4214)", async () => {
  const s = await standalone(`${ALLOW}  gmail: { send_to: ["*@example.com"] }\n`);
  const token = join(s.home, GOOGLE_TOKEN_FILE),
    open = fs.openSync,
    opened: string[] = [];
  const spy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path) === token) opened.push(String(path));
    return (open as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof fs.openSync);
  disposals.push(() => spy.mockRestore());
  for (const [args, operation] of [
    [["send", "r-1234567890123456789"], "gmail.draft.send"],
    [["trash", HALL], "gmail.trash"],
    [["trash", HALL, LOOM, SWINE], "gmail.trash"],
  ] as const) {
    expect(await s.run(...args), `CLI_IRREVERSIBLE_REFUSED ${args.join(" ")}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation,
        error: {
          code: "policy_denied",
          reason: "standalone_irreversible",
          message: expect.any(String),
        },
      },
    });
  }
  expect(opened, "CLI_IRREVERSIBLE_NO_CREDENTIAL_READ").toEqual([]);
  expect([s.fake.requests.length, existsSync(s.ledger)], "CLI_IRREVERSIBLE_NOTHING_OPENED").toEqual(
    [0, false],
  );
});

test("google standalone write refuses without standalone.reversible allow before any request", async () => {
  const s = await standalone("  modes: { reversible: allow }\n");
  expect(
    await s.run("modify", HALL, "--remove", "INBOX"),
    "CLI_STANDALONE_NOT_ALLOWED",
  ).toMatchObject({
    code: 1,
    json: { ok: false, error: { code: "policy_denied", reason: "standalone_not_allowed" } },
  });
  expect([s.fake.requests.length, existsSync(s.ledger)]).toEqual([0, false]);
});

test("google standalone modify that stops at a failed call keeps only the earned inverse and reports the rest", async () => {
  const s = await standalone();
  s.mailbox.script(`update_message_labels ${LOOM}`, { status: 403 });
  const result = await s.run("modify", HALL, LOOM, SWINE, "--remove", "INBOX");
  expect(result, "CLI_MODIFY_PARTIAL").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.modify",
      error: { code: "forbidden", reason: "http_403", message: "Google refused access." },
      partial: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [LOOM, SWINE],
        unknown_message_ids: [],
      },
    },
  });
  expect(s.inverses(), "CLI_MODIFY_PARTIAL_INVERSE").toEqual([
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: {
        kind: "gmail.modify",
        changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
        unknown_message_ids: [],
      },
    },
  ]);
});

/** The opposite delta of removing INBOX from one message. */
const undoArchive = (id: string) => ({
  message_id: id,
  add_label_ids: ["INBOX"],
  remove_label_ids: [],
});

test("google standalone modify killed after its second call leaves, at the next run, an unknown inverse of exactly the first two and the third unknown (#5520)", async () => {
  // The kill: the ledger as committed when Google receives the third call, the second call's answer already in.
  let calls = 0,
    atKill: Uint8Array | undefined;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels" && ++calls === 3) atKill = s.snapshot();
  });
  expect(await s.run("modify", HALL, LOOM, SWINE, "--remove", "INBOX")).toMatchObject({
    code: 0,
    json: { ok: true },
  });
  s.restore(atKill!);
  // The next run takes the write lock, settles what the kill left, then makes its own change.
  expect(await s.run("modify", BOW, "--remove", "INBOX"), "CLI_NEXT_RUN_WRITES").toMatchObject({
    code: 0,
    json: { ok: true },
  });
  expect(s.inverses(), "CLI_KILLED_MODIFY_UNKNOWN_PREFIX").toEqual([
    {
      operation: "gmail.modify",
      state: "unknown",
      inverse: {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [SWINE],
      },
    },
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: { kind: "gmail.modify", changes: [undoArchive(BOW)] },
    },
  ]);
});

test("google standalone modify killed after its second call and left past its expiry is unknown at the next run, kept with its recorded changes, and the settlement is logged (#5577)", async () => {
  let calls = 0,
    atKill: Uint8Array | undefined;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels" && ++calls === 3) atKill = s.snapshot();
  });
  expect(await s.run("modify", HALL, LOOM, SWINE, "--remove", "INBOX")).toMatchObject({
    code: 0,
    json: { ok: true },
  });
  s.restore(atKill!);
  // No write runs for longer than the inverse's seven days.
  s.age();
  const next = await s.runWithStderr("modify", BOW, "--remove", "INBOX");
  expect([next.code, next.json.ok], "CLI_NEXT_RUN_AFTER_EXPIRY_WRITES").toEqual([0, true]);
  // It can no longer be undone, but the record of what may have changed outlives the next write's removal of expired inverses.
  expect(s.inverses(), "CLI_EXPIRED_ORPHAN_KEPT_UNKNOWN").toEqual([
    {
      operation: "gmail.modify",
      state: "unknown",
      inverse: {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [SWINE],
      },
    },
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: { kind: "gmail.modify", changes: [undoArchive(BOW)] },
    },
  ]);
  expect(next.stderr, "CLI_SETTLEMENT_LOGGED").toBe(
    "Google writes: settled 1 interrupted Gmail write as unknown.\n",
  );
});

test("google standalone draft create killed as Google receives it is unknown at the next run, keeping what it recorded and inventing no draft id, past its expiry (#5577)", async () => {
  let atKill: Uint8Array | undefined;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "create_draft") atKill = s.snapshot();
  });
  expect(
    await s.run(
      "draft",
      "create",
      "--to",
      "penelope@example.com",
      "--subject",
      "Ithaca",
      "--body",
      "The ship is ready.",
    ),
  ).toMatchObject({ code: 0, json: { ok: true } });
  s.restore(atKill!);
  // No write runs for longer than the inverse's seven days: Google may hold the draft, and its record must not expire away.
  s.age();
  const next = await s.runWithStderr("modify", BOW, "--remove", "INBOX");
  expect([next.code, next.json.ok], "CLI_NEXT_RUN_AFTER_DRAFT_KILL_WRITES").toEqual([0, true]);
  expect(s.inverses(), "CLI_DRAFT_ORPHAN_UNKNOWN").toEqual([
    {
      operation: "gmail.draft.save",
      state: "unknown",
      inverse: { kind: "gmail.draft.delete", created_by_brain_kit: true },
    },
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: { kind: "gmail.modify", changes: [undoArchive(BOW)] },
    },
  ]);
  expect(next.stderr, "CLI_DRAFT_SETTLEMENT_LOGGED").toBe(
    "Google writes: settled 1 interrupted Gmail write as unknown.\n",
  );
});

test("google standalone modify killed at its first call leaves, at the next run, an unknown inverse with every message unknown, and its dead lock holder frees the lock (#5520)", async () => {
  // The kill: the ledger as committed when Google receives the first call, nothing recorded as changed.
  let atKill: Uint8Array | undefined;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels" && !atKill) atKill = s.snapshot();
  });
  // A run's own settlement comes before it records its own inverse, so it never settles the write it is making.
  expect(
    await s.run("modify", HALL, LOOM, "--remove", "INBOX"),
    "CLI_RUN_OWN_ROW_UNTOUCHED",
  ).toMatchObject({ code: 0, json: { ok: true } });
  s.restore(atKill!);
  // The killed run held the write lock. The lock is a kernel file lock (acquireLock): another process takes it and dies by SIGKILL.
  const lockPath = `${realpathSync(dirname(s.ledger))}/google.sqlite.write-lock.sqlite`;
  const holder = Bun.spawn(
    [process.execPath, join(import.meta.dir, "compute-race.run.ts"), "hold", lockPath],
    { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  disposals.push(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL");
    await holder.exited;
  });
  const reader = holder.stdout.getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  expect(new TextDecoder().decode(value).trim(), "CLI_LOCK_TAKEN_BY_HOLDER").toBe("held");
  // While the holder lives, nobody else gets the lock.
  const contender = tryLock(lockPath);
  contender?.release();
  expect(contender, "CLI_LOCK_HELD_WHILE_HOLDER_LIVES").toBeUndefined();
  holder.kill("SIGKILL");
  await holder.exited;
  expect([holder.exitCode, holder.signalCode], "CLI_LOCK_HOLDER_KILLED").toEqual([null, "SIGKILL"]);
  // The next run takes the freed lock, settles what the kill left, then makes its own change.
  expect(
    await s.run("modify", BOW, "--remove", "INBOX"),
    "CLI_NEXT_RUN_AFTER_KILLED_HOLDER",
  ).toMatchObject({ code: 0, json: { ok: true } });
  expect(s.inverses(), "CLI_FIRST_CALL_KILL_UNKNOWN").toEqual([
    {
      operation: "gmail.modify",
      state: "unknown",
      inverse: { kind: "gmail.modify", changes: [], unknown_message_ids: [HALL, LOOM] },
    },
    {
      operation: "gmail.modify",
      state: "confirmed",
      inverse: { kind: "gmail.modify", changes: [undoArchive(BOW)] },
    },
  ]);
}, 30_000);

test("google standalone write whose ledger is gone when it settles is never ok: Gmail made the change, and its undo record is missing", async () => {
  // The ledger disappears while Google runs the first call.
  let removing = true;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels" && removing) {
      removing = false;
      s.remove();
    }
  });
  expect(await s.run("modify", HALL, "--remove", "INBOX"), "CLI_UNSETTLED_CHANGE_NOT_OK").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.modify",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message:
          "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.",
      },
    },
  });
  expect(s.mailbox.messages.get(HALL)!.labelIds, "CLI_UNSETTLED_CHANGE_MADE").not.toContain(
    "INBOX",
  );
  // A modify whose record fails stops before its next message; its partial keeps saying what changed.
  removing = true;
  expect(
    await s.run("modify", LOOM, SWINE, "--remove", "INBOX"),
    "CLI_UNSETTLED_PARTIAL_KEPT",
  ).toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.modify",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message:
          "Gmail made part of this change, but its undo record could not be kept in the ledger. The partial result lists what changed.",
      },
      partial: {
        changed_message_ids: [LOOM],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [],
      },
    },
  });
  expect(
    s.writes().map((request) => request.params.arguments?.messageId),
    "CLI_UNSETTLED_NO_NEXT_CALL",
  ).toEqual([HALL, LOOM]);
});

test("google standalone modify whose call may have run and whose ledger is gone when it settles keeps outcome_unknown, and claims a change only where one was confirmed (#5577)", async () => {
  for (const [name, targets, partial] of [
    [
      "first call",
      [HALL, LOOM],
      { changed_message_ids: [], unchanged_message_ids: [LOOM], unknown_message_ids: [HALL] },
    ],
    [
      "second call",
      [HALL, LOOM, SWINE],
      { changed_message_ids: [HALL], unchanged_message_ids: [SWINE], unknown_message_ids: [LOOM] },
    ],
  ] as const) {
    // The ledger disappears while Google runs the call that may have run.
    const ambiguous = partial.unknown_message_ids[0],
      at = (targets as readonly string[]).indexOf(ambiguous) + 1;
    let calls = 0;
    const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (called) => {
      if (called === "update_message_labels" && ++calls === at) s.remove();
    });
    s.mailbox.script(`update_message_labels ${ambiguous}`, { result: { isError: true } });
    const result = await s.run("modify", ...targets, "--remove", "INBOX");
    expect(result, `CLI_UNSETTLED_AMBIGUOUS_KEEPS_UNKNOWN ${name}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation: "gmail.modify",
        error: {
          code: "outcome_unknown",
          reason: "tool_error",
          message: expect.stringContaining("could not be kept in the ledger"),
        },
        partial,
      },
    });
    const message = (result.json.error as { message: string }).message;
    expect(
      message.includes("made part of this change"),
      `CLI_UNSETTLED_CHANGE_CLAIMED_ONLY_IF_CONFIRMED ${name}`,
    ).toBe(partial.changed_message_ids.length > 0);
    expect(s.writes().map((request) => request.params.arguments?.messageId)).toEqual(
      targets.slice(0, at),
    );
  }
});

test("google standalone modify that needs no request and whose ledger is gone when it settles never says Gmail made a change (#5577)", async () => {
  const s = await standalone();
  // The ledger disappears at the policy read of the write's own final check, the only one after its inverse is committed.
  const prepared = () => s.inverses().some((row) => row.state === "prepared"),
    open = fs.openSync;
  const spy = spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, ...rest: unknown[]) => {
    if (String(path).endsWith("governance.md") && prepared()) s.remove();
    return (open as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof fs.openSync);
  disposals.push(() => spy.mockRestore());
  const result = await s.run("modify", HALL, "--add", "INBOX");
  expect(result, "CLI_UNSETTLED_NOOP_REFUSED").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.modify",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message: expect.stringContaining("could not be kept in the ledger"),
      },
    },
  });
  expect(
    [
      (result.json.error as { message: string }).message.includes("made this change"),
      s.writes().length,
    ],
    "CLI_UNSETTLED_NOOP_NO_CHANGE_CLAIMED",
  ).toEqual([false, 0]);
});

test("google standalone draft create whose read-back fails and whose ledger is gone when it settles still returns its draft id (#5577)", async () => {
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "create_draft") s.remove();
  });
  s.mailbox.script("get_draft", { result: { isError: true } });
  const result = await s.run(
    "draft",
    "create",
    "--to",
    "penelope@example.com",
    "--subject",
    "Ithaca",
    "--body",
    "The ship is ready.",
  );
  const id = [...s.mailbox.drafts.keys()][0]!;
  expect(result, "CLI_UNSETTLED_DRAFT_ID_KEPT").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.draft.save",
      error: {
        code: "outcome_unknown",
        reason: "write_unconfirmed",
        message: expect.stringContaining("could not be kept in the ledger"),
      },
      draft_id: id,
    },
  });
});

test("google standalone draft create Google confirmed whose ledger is gone when it settles still returns its draft id (#5577)", async () => {
  // The ledger disappears while Google creates the draft; the read-back confirms it.
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "create_draft") s.remove();
  });
  const result = await s.run(
    "draft",
    "create",
    "--to",
    "penelope@example.com",
    "--subject",
    "Ithaca",
    "--body",
    "The ship is ready.",
  );
  const id = [...s.mailbox.drafts.keys()][0]!;
  expect(result, "CLI_CONFIRMED_UNRECORDED_DRAFT_ID").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.draft.save",
      error: {
        code: "unavailable",
        reason: "recording_unavailable",
        message:
          "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.",
      },
      draft_id: id,
    },
  });
  expect(existsSync(s.ledger), "CLI_CONFIRMED_UNRECORDED_CREATES_NOTHING").toBe(false);
  // In human output, the draft's line does not call a draft Google confirmed unverified.
  const human = await runCliInProcess(s.brain, [
    "google",
    "gmail",
    "draft",
    "create",
    "--to",
    "penelope@example.com",
    "--subject",
    "Ithaca",
    "--body",
    "The ship is ready.",
    "--human",
  ]);
  const next = [...s.mailbox.drafts.keys()].find((draft) => draft !== id)!;
  expect(
    [human.code, human.stderr.split("\n").filter((line) => line.startsWith("Draft: "))],
    "CLI_CONFIRMED_UNRECORDED_HUMAN_DRAFT",
  ).toEqual([1, [`Draft: ${next}.`]]);
});

test("google standalone write Google confirmed whose confirmation in the ledger fails keeps an unknown record of the change, a draft's id included (#5577)", async () => {
  for (const name of ["modify", "draft create"] as const) {
    // Only the ledger's confirmation of the inverse fails; the row is still there to settle unknown.
    const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (called) => {
      if (called !== "update_message_labels" && called !== "create_draft") return;
      const db = new Database(s.ledger);
      try {
        db.exec(
          `CREATE TRIGGER IF NOT EXISTS confirm_failure BEFORE UPDATE ON standalone_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'confirm failed'); END`,
        );
      } finally {
        db.close();
      }
    });
    const result =
      name === "modify"
        ? await s.run("modify", HALL, "--remove", "INBOX")
        : await s.run(
            "draft",
            "create",
            "--to",
            "penelope@example.com",
            "--subject",
            "Ithaca",
            "--body",
            "The ship is ready.",
          );
    const id = [...s.mailbox.drafts.keys()][0];
    expect(result, `CLI_CONFIRMED_UNRECORDED_ANSWER ${name}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation: name === "modify" ? "gmail.modify" : "gmail.draft.save",
        error: {
          code: "unavailable",
          reason: "recording_unavailable",
          message:
            "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.",
        },
        ...(name === "modify" ? {} : { draft_id: id }),
      },
    });
    expect(s.inverses(), `CLI_CONFIRMED_UNRECORDED_FALLBACK ${name}`).toEqual([
      name === "modify"
        ? {
            operation: "gmail.modify",
            state: "unknown",
            inverse: {
              kind: "gmail.modify",
              changes: [undoArchive(HALL)],
              unknown_message_ids: [],
            },
          }
        : {
            operation: "gmail.draft.save",
            state: "unknown",
            inverse: {
              kind: "gmail.draft.delete",
              created_by_brain_kit: true,
              result: { id, verified: false },
            },
          },
    ]);
  }
});

test("google standalone modify whose last message's record and then its confirmation fail keeps every message Google changed in its unknown record (#5592)", async () => {
  // The record of the last changed message fails, so its call still counts as the write's success; then its confirmation fails.
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (called) => {
    if (called !== "update_message_labels") return;
    const db = new Database(s.ledger);
    try {
      db.exec(`CREATE TRIGGER IF NOT EXISTS last_record_failure BEFORE UPDATE ON standalone_inverses
        WHEN NEW.state='prepared' AND json_array_length(NEW.inverse_json,'$.changed_message_ids')=2 BEGIN SELECT RAISE(ABORT,'record failed'); END`);
      db.exec(
        `CREATE TRIGGER IF NOT EXISTS confirm_failure BEFORE UPDATE ON standalone_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'confirm failed'); END`,
      );
    } finally {
      db.close();
    }
  });
  const result = await s.run("modify", HALL, LOOM, "--remove", "INBOX");
  expect(
    [result, s.writes().map((request) => request.params.arguments?.messageId)],
    "CLI_LAST_UNRECORDED_ANSWER",
  ).toEqual([
    {
      code: 1,
      json: {
        ok: false,
        operation: "gmail.modify",
        error: {
          code: "unavailable",
          reason: "recording_unavailable",
          message:
            "Gmail made this change, but its undo record could not be kept in the ledger. Do not repeat it.",
        },
      },
    },
    [HALL, LOOM],
  ]);
  // Google confirmed both: the record keeps the undo of both, and no message is unknown.
  expect(s.inverses(), "CLI_LAST_UNRECORDED_KEEPS_EVERY_CHANGE").toEqual([
    {
      operation: "gmail.modify",
      state: "unknown",
      inverse: {
        kind: "gmail.modify",
        changes: [undoArchive(HALL), undoArchive(LOOM)],
        unknown_message_ids: [],
      },
    },
  ]);
});

test("google standalone write after an interrupted write with an unreadable record runs, settles it unknown as stored, and names it (#5592)", async () => {
  const s = await standalone();
  expect(await s.run("modify", BOW, "--remove", "INBOX")).toMatchObject({
    code: 0,
    json: { ok: true },
  });
  // A write that died after its first call, one whose record is not JSON, and one not a modify's shape.
  const corrupt = '{"kind":"gmail.modify","changes":[',
    misshapen = JSON.stringify({ kind: "gmail.modify", changes: HALL });
  const db = new Database(s.ledger);
  try {
    for (const [id, json] of [
      [
        "interrupted",
        JSON.stringify({
          kind: "gmail.modify",
          changes: [undoArchive(HALL), undoArchive(LOOM)],
          changed_message_ids: [HALL],
        }),
      ],
      ["corrupt", corrupt],
      ["misshapen", misshapen],
    ])
      db.query(
        "INSERT INTO standalone_inverses VALUES(?,'ithaca',?,'gmail.modify','prepared',?,'{}',?,?)",
      ).run(id, "odysseus@example.com", json, Date.now(), Date.now() + 60_000);
  } finally {
    db.close();
  }
  const next = await s.runWithStderr("modify", LOOM, "--remove", "INBOX");
  expect([next.code, next.json.ok], "CLI_UNREADABLE_ORPHAN_WRITES").toEqual([0, true]);
  const read = new Database(s.ledger, { readonly: true });
  try {
    expect(
      read
        .query(
          "SELECT id,state,inverse_json FROM standalone_inverses WHERE id IN ('corrupt','interrupted','misshapen') ORDER BY id",
        )
        .all(),
      "CLI_UNREADABLE_ORPHAN_KEPT_AS_STORED",
    ).toEqual([
      { id: "corrupt", state: "unknown", inverse_json: corrupt },
      {
        id: "interrupted",
        state: "unknown",
        inverse_json: JSON.stringify({
          kind: "gmail.modify",
          changes: [undoArchive(HALL)],
          unknown_message_ids: [LOOM],
        }),
      },
      { id: "misshapen", state: "unknown", inverse_json: misshapen },
    ]);
  } finally {
    read.close();
  }
  // The count keeps every write it settled; each unreadable one is named once.
  const named = (id: string) =>
    `Google writes: interrupted Gmail write ${id} has an unreadable record; it was settled unknown with its record kept as stored.`;
  const lines = next.stderr.trimEnd().split("\n");
  expect([lines[0], lines.slice(1).sort()], "CLI_UNREADABLE_ORPHAN_LOGGED").toEqual([
    "Google writes: settled 3 interrupted Gmail writes as unknown.",
    [named("corrupt"), named("misshapen")],
  ]);
});

test("google standalone write that never dispatched leaves no row after the next run, as before (#5520)", async () => {
  // The policy changes as the inverse's id is drawn: the row is committed, and the call's own admission refuses it.
  let armed = false,
    fired = 0;
  const s: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "get_message") armed = true;
  });
  const real = crypto.randomUUID.bind(crypto);
  const uuid = spyOn(crypto, "randomUUID").mockImplementation(() => {
    if (armed && fired++ === 0) googlePolicy(s.brain, "  modes: { reversible: allow }\n");
    return real();
  });
  disposals.push(() => uuid.mockRestore());
  expect(
    await s.run("modify", HALL, LOOM, "--remove", "INBOX"),
    "CLI_UNDISPATCHED_REFUSED",
  ).toMatchObject({ code: 1, json: { ok: false, error: { reason: "policy_changed" } } });
  googlePolicy(s.brain, ALLOW);
  expect(await s.run("modify", BOW, "--remove", "INBOX")).toMatchObject({
    code: 0,
    json: { ok: true },
  });
  expect(
    [s.writes().map((request) => request.params.arguments?.messageId), s.inverses()],
    "CLI_UNDISPATCHED_NO_ROW_AFTER_NEXT_RUN",
  ).toEqual([
    [BOW],
    [
      {
        operation: "gmail.modify",
        state: "confirmed",
        inverse: { kind: "gmail.modify", changes: [undoArchive(BOW)] },
      },
    ],
  ]);
});

test("google standalone declines Google's confirmation of a write: a terminal shows no card", async () => {
  const s = await standalone();
  s.mailbox.script(`update_message_labels ${HALL}`, { result: prompt() });
  const result = await s.run("modify", HALL, "--remove", "INBOX");
  expect(result, "CLI_CONFIRMATION_DECLINED").toMatchObject({
    code: 1,
    json: { ok: false, error: { code: "approval_denied", reason: "confirmation_not_shown" } },
  });
  expect(JSON.stringify(result.json)).not.toContain("Penelope waits at the loom");
  expect(s.writes().map((request) => request.params.inputResponses ?? null)).toEqual([null]);
  expect(s.inverses(), "CLI_CONFIRMATION_DECLINED_WITHDRAWS").toEqual([]);
});

test("google standalone modify whose failed call may have run answers outcome_unknown with partial, as the host does", async () => {
  for (const [name, step, reason] of [
    ["tool error", { result: { isError: true } }, "tool_error"],
    ["unreadable result", { data: { labelIds: ["INBOX"] } }, "unexpected_shape"],
  ] as const) {
    const s = await standalone();
    s.mailbox.script(`update_message_labels ${LOOM}`, step);
    const result = await s.run("modify", HALL, LOOM, SWINE, "--remove", "INBOX");
    expect(result, `CLI_MODIFY_AMBIGUOUS_PARTIAL ${name}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation: "gmail.modify",
        error: { code: "outcome_unknown", reason, message: expect.any(String) },
        partial: {
          changed_message_ids: [HALL],
          unchanged_message_ids: [SWINE],
          unknown_message_ids: [LOOM],
        },
      },
    });
    // The failed call may have changed its message: the inverse is not resolved, so it is unknown (#5577).
    const kept = {
      operation: "gmail.modify",
      state: "unknown",
      inverse: { kind: "gmail.modify", changes: [undoArchive(HALL)], unknown_message_ids: [LOOM] },
    };
    expect(s.inverses(), `CLI_MODIFY_AMBIGUOUS_PARTIAL_INVERSE ${name}`).toEqual([kept]);
    // Its seven days end its undo, never the record: the next write's removal of expired inverses keeps it.
    s.age();
    expect(await s.run("modify", BOW, "--remove", "INBOX")).toMatchObject({
      code: 0,
      json: { ok: true },
    });
    expect(s.inverses()[0], `CLI_PARTIAL_UNKNOWN_OUTLIVES_EXPIRY ${name}`).toEqual(kept);
  }
});

test("google standalone draft create whose read-back fails keeps the draft id Google returned, unverified", async () => {
  const s = await standalone();
  s.mailbox.script("get_draft", { result: { isError: true } });
  const result = await s.run(
    "draft",
    "create",
    "--to",
    "penelope@example.com",
    "--subject",
    "Ithaca",
    "--body",
    "The ship is ready.",
  );
  const id = [...s.mailbox.drafts.keys()][0]!;
  expect(result, "CLI_DRAFT_ID_KEPT").toEqual({
    code: 1,
    json: {
      ok: false,
      operation: "gmail.draft.save",
      error: { code: "outcome_unknown", reason: "write_unconfirmed", message: expect.any(String) },
      draft_id: id,
    },
  });
  expect(s.inverses(), "CLI_DRAFT_ID_UNVERIFIED_TARGET").toEqual([
    {
      operation: "gmail.draft.save",
      state: "unknown",
      inverse: {
        kind: "gmail.draft.delete",
        created_by_brain_kit: true,
        result: { id, verified: false },
      },
    },
  ]);
});

test("google standalone modify whose messages already hold the change makes no request and keeps nothing a policy change refuses", async () => {
  const s = await standalone();
  expect(await s.run("modify", HALL, "--add", "INBOX"), "CLI_NOOP_MODIFY").toEqual({
    code: 0,
    json: {
      ok: true,
      operation: "gmail.modify",
      data: { message_ids: [], add_label_ids: ["INBOX"], remove_label_ids: [] },
    },
  });
  expect(s.writes(), "CLI_NOOP_NO_REQUEST").toEqual([]);
  // The policy changes while the labels are pre-read: the decision under the policy as it reads now refuses, and nothing is kept.
  let changed: Awaited<ReturnType<typeof standalone>> | undefined;
  changed = await standalone(ALLOW, (name) => {
    if (name === "get_message") googlePolicy(changed!.brain, "  modes: { reversible: allow }\n");
  });
  expect(await changed.run("modify", HALL, "--add", "INBOX"), "CLI_NOOP_LIVE_CHECK").toMatchObject({
    code: 1,
    json: { ok: false, error: { reason: "policy_changed" } },
  });
  expect([changed.writes().length, changed.inverses()], "CLI_NOOP_REFUSAL_WITHDRAWS").toEqual([
    0,
    [],
  ]);
  // The policy changes after the post-preparation decision, as the inverse's id is drawn: only the no-op's own final check can see it.
  let armed = false,
    fired = 0;
  const late: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "get_message") armed = true;
  });
  const real = crypto.randomUUID.bind(crypto);
  const uuid = spyOn(crypto, "randomUUID").mockImplementation(() => {
    if (armed && fired++ === 0) googlePolicy(late.brain, "  modes: { reversible: allow }\n");
    return real();
  });
  disposals.push(() => uuid.mockRestore());
  expect(await late.run("modify", HALL, "--add", "INBOX"), "CLI_NOOP_FINAL_CHECK").toMatchObject({
    code: 1,
    json: { ok: false, error: { reason: "policy_changed" } },
  });
  expect(
    [fired > 0, late.writes().length, late.inverses()],
    "CLI_NOOP_FINAL_CHECK_WITHDRAWS",
  ).toEqual([true, 0, []]);
});

/** Whether a refusal says nothing was changed, no further changes were made, or that nothing was sent. */
const claims = (json: Record<string, unknown>) => {
  const message = (json.error as { message: string }).message;
  return {
    unchanged: /nothing was changed/i.test(message),
    further: /no further changes were made/i.test(message),
    unsent: /nothing was sent|sent nothing/i.test(message),
  };
};

test("google standalone policy change after its pre-reads says nothing was changed, never that nothing was sent (#5563)", async () => {
  // The policy changes while the labels are pre-read.
  let s: Awaited<ReturnType<typeof standalone>> | undefined;
  s = await standalone(ALLOW, (name) => {
    if (name === "get_message") googlePolicy(s!.brain, "  modes: { reversible: allow }\n");
  });
  const changed = await s.run("modify", HALL, "--remove", "INBOX");
  expect(changed, "CLI_AFTER_READ_POLICY_CHANGED").toMatchObject({
    code: 1,
    json: { ok: false, error: { reason: "policy_changed" } },
  });
  expect(
    [s.fake.calls.includes("get_message"), claims(changed.json)],
    "CLI_AFTER_READ_POLICY_CHANGED_NOTHING_CHANGED",
  ).toEqual([true, { unchanged: true, further: false, unsent: false }]);
});

test("google standalone write that cannot be recorded after its pre-reads says nothing was changed, never that nothing was sent (#5563)", async () => {
  // The inverse cannot be prepared after the pre-reads: its id cannot be drawn.
  let armed = false,
    fired = 0;
  const t: Awaited<ReturnType<typeof standalone>> = await standalone(ALLOW, (name) => {
    if (name === "get_message") armed = true;
  });
  const real = crypto.randomUUID.bind(crypto);
  const uuid = spyOn(crypto, "randomUUID").mockImplementation(() => {
    if (armed && fired++ === 0) throw new Error("the loom is unstrung");
    return real();
  });
  disposals.push(() => uuid.mockRestore());
  const unrecorded = await t.run("modify", HALL, "--remove", "INBOX");
  expect(unrecorded, "CLI_AFTER_READ_RECORDING_UNAVAILABLE").toMatchObject({
    code: 1,
    json: { ok: false, error: { reason: "recording_unavailable" } },
  });
  expect(
    [fired > 0, t.fake.calls.includes("get_message"), t.writes().length, claims(unrecorded.json)],
    "CLI_AFTER_READ_RECORDING_NOTHING_CHANGED",
  ).toEqual([true, true, 0, { unchanged: true, further: false, unsent: false }]);
});

test("google standalone modify stopped after its first message changed says no further changes were made, and keeps what changed (#5563)", async () => {
  let s: Awaited<ReturnType<typeof standalone>> | undefined,
    changed = false;
  s = await standalone(ALLOW, (name) => {
    if (name === "update_message_labels" && !changed) {
      changed = true;
      googlePolicy(s!.brain, "  modes: { reversible: allow }\n");
    }
  });
  const result = await s.run("modify", HALL, SWINE, "--remove", "INBOX");
  expect(result, "CLI_BETWEEN_CALLS_PARTIAL").toMatchObject({
    code: 1,
    json: {
      ok: false,
      error: { code: "policy_denied", reason: "policy_changed" },
      partial: {
        changed_message_ids: [HALL],
        unchanged_message_ids: [SWINE],
        unknown_message_ids: [],
      },
    },
  });
  expect(claims(result.json), "CLI_BETWEEN_CALLS_NO_FURTHER").toEqual({
    unchanged: false,
    further: true,
    unsent: false,
  });
  expect(s.writes().map((request) => request.params.arguments?.messageId)).toEqual([HALL]);
});

test("google standalone write on a read-only connection refuses write_scope_missing before the ledger or any request (#5518)", async () => {
  const s = await standalone(ALLOW, undefined, GOOGLE_TEST_RECORD);
  for (const [args, operation] of [
    [["modify", HALL, "--remove", "INBOX"], "gmail.modify"],
    [
      [
        "draft",
        "create",
        "--to",
        "penelope@example.com",
        "--subject",
        "Ithaca",
        "--body",
        "The ship is ready.",
      ],
      "gmail.draft.save",
    ],
  ] as const) {
    expect(await s.run(...args), `CLI_READ_ONLY_WRITE_REFUSED ${operation}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation,
        error: {
          code: "unavailable",
          reason: "write_scope_missing",
          message: expect.stringContaining("brain google connect --write"),
        },
      },
    });
  }
  expect([s.fake.requests.length, existsSync(s.ledger)], "CLI_READ_ONLY_NOTHING_OPENED").toEqual([
    0,
    false,
  ]);
  // Only writes are restricted: the same read-only connection still reads.
  const labels = await runCliInProcess(s.brain, ["google", "gmail", "labels", "--json"]);
  expect(
    [labels.code, (JSON.parse(labels.stdout) as { ok: boolean }).ok],
    "CLI_READ_ONLY_STILL_READS",
  ).toEqual([0, true]);
  // Control: the same home with the grant connect --write stores writes.
  await writeGoogleTokenFile(s.home, GOOGLE_TEST_WRITE_RECORD, GOOGLE_TEST_KEY);
  expect(await s.run("modify", HALL, "--remove", "INBOX"), "CLI_WRITE_GRANT_WRITES").toMatchObject({
    code: 0,
    json: { ok: true, operation: "gmail.modify" },
  });
});

test("google standalone write under the server's home refuses host_home, as disconnect does, before any request, lock or ledger row (#5128)", async () => {
  const s = await standalone();
  const host = (root: string) =>
    createStandaloneGoogle({
      terminal: null,
      root,
      fetch: s.fake.fetch,
      tokenFetch: fakeTokenFetch,
      env: {
        BRAIN_UI_GOOGLE_HOME: s.home,
        BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
        BRAIN_GOOGLE_ROOT_UID: String(statSync("/").uid),
        BRAIN_GOOGLE_LEDGER: s.ledger,
      },
    });
  // Control: the server's home is usable and connected with the write scope, so only the boundary refuses.
  expect(await host(s.brain).status(), "CLI_HOST_HOME_AVAILABLE_CONTROL").toMatchObject({
    ok: true,
    data: { boundary: "host", state: "available", scopes: { write: true } },
  });
  // The helper's disposal puts the standalone service back.
  googleCommandDeps.create = host;
  for (const [args, operation] of [
    [["modify", HALL, "--remove", "INBOX"], "gmail.modify"],
    [
      [
        "draft",
        "create",
        "--to",
        "penelope@example.com",
        "--subject",
        "Ithaca",
        "--body",
        "The ship is ready.",
      ],
      "gmail.draft.save",
    ],
  ] as const) {
    expect(await s.run(...args), `CLI_HOST_HOME_WRITE_REFUSED ${operation}`).toEqual({
      code: 1,
      json: {
        ok: false,
        operation,
        error: {
          code: "unavailable",
          reason: "host_home",
          message: expect.stringContaining("BRAIN_UI_GOOGLE_HOME is the server's home"),
        },
      },
    });
  }
  // No request, and neither the ledger nor its lock directory: no undo record can belong to the server's home.
  expect(
    [s.fake.requests.length, existsSync(s.ledger), existsSync(dirname(s.ledger))],
    "CLI_HOST_HOME_WRITE_NOTHING_OPENED",
  ).toEqual([0, false, false]);
});

test("google status --json reports whether the stored connection holds the Gmail write scope (#5518)", async () => {
  const s = await standalone(ALLOW, undefined, GOOGLE_TEST_RECORD);
  const scopes = async () => {
    const result = await runCliInProcess(s.brain, ["google", "status", "--json"]);
    expect(result.code).toBe(0);
    return (JSON.parse(result.stdout) as { data: { scopes: unknown } }).data.scopes;
  };
  expect(await scopes(), "CLI_STATUS_READ_ONLY_GRANT").toEqual({
    granted: GOOGLE_TEST_SCOPES,
    required: GOOGLE_TEST_SCOPES,
    missing: [],
    broader: [],
    write: false,
    warning: null,
  });
  // connect --write's grant is not broader than what connect asks for.
  await writeGoogleTokenFile(s.home, GOOGLE_TEST_WRITE_RECORD, GOOGLE_TEST_KEY);
  expect(await scopes(), "CLI_STATUS_WRITE_GRANT").toEqual({
    granted: GOOGLE_TEST_WRITE_SCOPES,
    required: GOOGLE_TEST_SCOPES,
    missing: [],
    broader: [],
    write: true,
    warning: null,
  });
  const compose = "https://www.googleapis.com/auth/gmail.compose";
  await writeGoogleTokenFile(
    s.home,
    { ...GOOGLE_TEST_WRITE_RECORD, scopes: [...GOOGLE_TEST_WRITE_SCOPES, compose] },
    GOOGLE_TEST_KEY,
  );
  expect(await scopes(), "CLI_STATUS_OTHER_SCOPE_BROADER").toEqual({
    granted: [...GOOGLE_TEST_WRITE_SCOPES, compose],
    required: GOOGLE_TEST_SCOPES,
    missing: [],
    broader: [compose],
    write: true,
    warning: expect.stringContaining("brain google connect"),
  });
  rmSync(join(s.home, GOOGLE_TOKEN_FILE));
  expect(await scopes(), "CLI_STATUS_NO_RECORD").toEqual({
    granted: null,
    required: GOOGLE_TEST_SCOPES,
    missing: GOOGLE_TEST_SCOPES,
    broader: [],
    write: null,
    warning: null,
  });
});
