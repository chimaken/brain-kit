/**
 * The Google token file and its access tokens (#4206; plan
 * docs/plans/google-workspace.md §8 and §10): the sealed envelope, the
 * atomic 0600 file, one OAuth refresh and the in-memory session the MCP
 * transport asks. Offline: the token endpoint is a fake `fetch`, and the
 * MCP server is the loopback fake from ./support.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createCipheriv, createDecipheriv, scryptSync } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createGoogleMcpClient } from "@schlessera/brain-common/internal/google-mcp";
import {
  createGoogleTokenReader,
  createGoogleTokenSession,
  GOOGLE_REFRESH_MARGIN_MS,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_TOKEN_FILE,
  googleTokenKeyProblem,
  GoogleTokenError,
  openGoogleToken,
  readGoogleTokenFile,
  refreshGoogleAccessToken,
  sealGoogleToken,
  writeGoogleTokenFile,
  type GoogleRefreshFailure,
  type GoogleTokenEvent,
  type GoogleTokenFetch,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
// The write's test-only file-operations seam and the read's attempt bound are not on the entry point.
import {
  GOOGLE_TOKEN_READ_ATTEMPTS,
  type GoogleTokenFileOperations,
} from "../src/google/token/file.js";
import * as envelope from "../src/google/token/envelope.ts";
import { fakeMcp } from "./support/google-mcp.js";
import { until } from "../../../tests/helpers/until";

const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
const OTHER_KEY = "antinous-courts-the-queen-of-ithaca-0123456789";
const MARKER = "1//odysseus-refresh-marker-ithaca-loom-0412";
const record = (overrides: Partial<GoogleTokenRecord> = {}): GoogleTokenRecord => ({
  version: 1,
  clientId: "ithaca-client.apps.example.com",
  clientSecret: "GOCSPX-telemachus-client-secret",
  refreshToken: MARKER,
  account: { email: "odysseus@example.com", subject: "110248495921238986420" },
  scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  connectedAt: "2026-07-12T09:00:00.000Z",
  ...overrides,
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(root, 0o700);
    } catch {
      /* gone */
    }
    rmSync(root, { recursive: true, force: true });
  }
});
function home(): string {
  const root = mkdtempSync(join(tmpdir(), "odysseus-google-token-"));
  roots.push(root);
  chmodSync(root, 0o700);
  return root;
}

/** The marker, and every base64 form it takes at each of the three byte alignments, standard and URL-safe. */
function markerForms(marker: string): string[] {
  const forms = new Set([marker, Buffer.from(marker).toString("hex")]);
  for (let shift = 0; shift < 3; shift++) {
    const encoded = Buffer.concat([Buffer.alloc(shift), Buffer.from(marker)]).toString("base64");
    // Drop the characters that mix in the alignment bytes or the padding.
    const core = encoded.slice(Math.ceil((shift * 4) / 3) + 1, -4);
    forms.add(core);
    forms.add(core.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...forms];
}
const holdsMarker = (bytes: Buffer | string, marker = MARKER) =>
  markerForms(marker).some((form) =>
    (typeof bytes === "string" ? bytes : bytes.toString("latin1")).includes(form),
  );
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );

/** A fake token endpoint: each call answers the next scripted response. */
function endpoint(...answers: (() => Response | Promise<Response>)[]) {
  const calls: { url: string; init: RequestInit; form: URLSearchParams }[] = [];
  const fetch: GoogleTokenFetch = async (url, init) => {
    calls.push({ url, init, form: new URLSearchParams(String(init.body)) });
    const answer = answers.shift();
    if (!answer) throw new Error("no scripted token answer");
    return answer();
  };
  return { fetch, calls };
}
const granted =
  (token: string, expiresIn = 3599, extra: Record<string, unknown> = {}) =>
  () =>
    Response.json({
      access_token: token,
      expires_in: expiresIn,
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      token_type: "Bearer",
      ...extra,
    });
const refused =
  (error: string, status = 400) =>
  () =>
    Response.json({ error, error_description: "Penelope will not have it" }, { status });

describe("google token: the envelope", () => {
  test("google: a sealed record opens with its key, and the envelope has the fixed header with a fresh salt and IV each time", async () => {
    const first = JSON.parse(await sealGoogleToken(record(), KEY)),
      second = JSON.parse(await sealGoogleToken(record(), KEY));
    expect(Object.keys(first).sort(), "ENVELOPE_KEYS").toEqual(["alg", "ct", "iv", "kdf", "v"]);
    expect(
      { v: first.v, alg: first.alg, kdf: { ...first.kdf, salt: undefined } },
      "ENVELOPE_HEADER",
    ).toEqual({
      v: 1,
      alg: "A256GCM",
      kdf: { alg: "scrypt", N: 32768, r: 8, p: 1, salt: undefined },
    });
    expect(
      [Buffer.from(first.kdf.salt, "base64").length, Buffer.from(first.iv, "base64").length],
      "SALT_AND_IV_SIZES",
    ).toEqual([16, 12]);
    expect(first.kdf.salt, "FRESH_SALT").not.toBe(second.kdf.salt);
    expect(first.iv, "FRESH_IV").not.toBe(second.iv);
    expect(await openGoogleToken(JSON.stringify(first), KEY), "ROUND_TRIP").toEqual({
      ok: true,
      record: record(),
    });
    // Formatting does not matter: the authenticated data is the header serialised canonically.
    const reordered = JSON.stringify(
      {
        ct: first.ct,
        iv: first.iv,
        alg: first.alg,
        kdf: { salt: first.kdf.salt, p: 1, r: 8, N: 32768, alg: "scrypt" },
        v: 1,
      },
      null,
      2,
    );
    expect(await openGoogleToken(reordered, KEY), "REFORMATTED_ENVELOPE_OPENS").toEqual({
      ok: true,
      record: record(),
    });
    const without = record();
    delete without.clientSecret;
    delete (without.account as { subject?: string }).subject;
    expect(
      await openGoogleToken(await sealGoogleToken(without, KEY), KEY),
      "OPTIONAL_FIELDS_OMITTED",
    ).toEqual({ ok: true, record: without });
  });

  test("google: the ciphertext is bound to the header: the authenticated data is the envelope without ct, canonically", async () => {
    const sealed = JSON.parse(await sealGoogleToken(record(), KEY));
    const key = scryptSync(Buffer.from(KEY), Buffer.from(sealed.kdf.salt, "base64"), 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    });
    const ct = Buffer.from(sealed.ct, "base64");
    const decrypt = (aad: string | null) => {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"), {
          authTagLength: 16,
        });
        if (aad !== null) decipher.setAAD(Buffer.from(aad));
        decipher.setAuthTag(ct.subarray(ct.length - 16));
        return JSON.parse(
          Buffer.concat([
            decipher.update(ct.subarray(0, ct.length - 16)),
            decipher.final(),
          ]).toString(),
        ).refreshToken as string;
      } catch {
        return null;
      }
    };
    const canonical = `{"alg":"A256GCM","iv":${JSON.stringify(sealed.iv)},"kdf":{"N":32768,"alg":"scrypt","p":1,"r":8,"salt":${JSON.stringify(sealed.kdf.salt)}},"v":1}`;
    expect(decrypt(canonical), "SEALED_WITH_THE_CANONICAL_HEADER_AS_AAD").toBe(MARKER);
    expect(decrypt(null), "NOT_SEALED_WITHOUT_AAD").toBeNull();
    // The other side: a ciphertext sealed under another header's authenticated data does not open under this one.
    const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"), {
      authTagLength: 16,
    });
    cipher.setAAD(Buffer.from(canonical.replace('"v":1', '"v":2')));
    const forged = Buffer.concat([
      cipher.update(JSON.stringify(record())),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    expect(
      await openGoogleToken(JSON.stringify({ ...sealed, ct: forged.toString("base64") }), KEY),
      "OTHER_HEADER_AAD_REFUSED",
    ).toEqual({ ok: false, reason: "token_key_mismatch" });
  });

  test("google: a wrong key and a changed byte answer token_key_mismatch, never a throw", async () => {
    const text = await sealGoogleToken(record(), KEY);
    expect(await openGoogleToken(text, OTHER_KEY), "WRONG_KEY").toEqual({
      ok: false,
      reason: "token_key_mismatch",
    });
    const sealed = JSON.parse(text);
    const flip = (value: string, at: number) => {
      const bytes = Buffer.from(value, "base64");
      bytes[at]! ^= 0x01;
      return bytes.toString("base64");
    };
    const ct = Buffer.from(sealed.ct, "base64");
    for (const [name, changed] of [
      ["a ciphertext byte", { ...sealed, ct: flip(sealed.ct, 0) }],
      ["the tag", { ...sealed, ct: flip(sealed.ct, ct.length - 1) }],
      ["the IV", { ...sealed, iv: flip(sealed.iv, 0) }],
      ["the salt", { ...sealed, kdf: { ...sealed.kdf, salt: flip(sealed.kdf.salt, 0) } }],
    ] as const) {
      expect(
        await openGoogleToken(JSON.stringify(changed), KEY),
        `CHANGED_BYTE_REFUSED: ${name}`,
      ).toEqual({ ok: false, reason: "token_key_mismatch" });
    }
  });

  test("google: another version or other parameters are token_unsupported; anything else that is not an envelope is token_malformed", async () => {
    const sealed = JSON.parse(await sealGoogleToken(record(), KEY));
    const rows: [string, unknown, "token_unsupported" | "token_malformed"][] = [
      ["envelope version 2", { ...sealed, v: 2 }, "token_unsupported"],
      ["a cheaper scrypt", { ...sealed, kdf: { ...sealed.kdf, N: 16384 } }, "token_unsupported"],
      [
        "an unbounded scrypt",
        { ...sealed, kdf: { ...sealed.kdf, N: 2 ** 30 } },
        "token_unsupported",
      ],
      ["another cipher", { ...sealed, alg: "A128GCM" }, "token_unsupported"],
      ["no version", { ...sealed, v: undefined }, "token_malformed"],
      ["no ciphertext", { ...sealed, ct: undefined }, "token_malformed"],
      ["an extra field", { ...sealed, note: "Argos" }, "token_malformed"],
      [
        "a short salt",
        { ...sealed, kdf: { ...sealed.kdf, salt: Buffer.alloc(8).toString("base64") } },
        "token_malformed",
      ],
      ["an IV that is not base64", { ...sealed, iv: "not*base64*at*all" }, "token_malformed"],
      ["an array", [sealed], "token_malformed"],
    ];
    for (const [name, value, reason] of rows)
      expect(await openGoogleToken(JSON.stringify(value), KEY), name).toEqual({
        ok: false,
        reason,
      });
    expect(await openGoogleToken("Odysseus was here", KEY), "NOT_JSON").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    // A well-sealed envelope whose record is of another version, or not a record.
    const sealedPlain = async (plain: unknown) => {
      const head = { ...sealed, ct: undefined };
      const key = scryptSync(Buffer.from(KEY), Buffer.from(sealed.kdf.salt, "base64"), 32, {
        N: 32768,
        r: 8,
        p: 1,
        maxmem: 64 * 1024 * 1024,
      });
      const cipher = createCipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"), {
        authTagLength: 16,
      });
      cipher.setAAD(
        Buffer.from(
          `{"alg":"A256GCM","iv":${JSON.stringify(sealed.iv)},"kdf":{"N":32768,"alg":"scrypt","p":1,"r":8,"salt":${JSON.stringify(sealed.kdf.salt)}},"v":1}`,
        ),
      );
      return JSON.stringify({
        ...head,
        ct: Buffer.concat([
          cipher.update(JSON.stringify(plain)),
          cipher.final(),
          cipher.getAuthTag(),
        ]).toString("base64"),
      });
    };
    expect(
      await openGoogleToken(await sealedPlain({ ...record(), version: 2 }), KEY),
      "RECORD_VERSION_2",
    ).toEqual({ ok: false, reason: "token_unsupported" });
    expect(
      await openGoogleToken(await sealedPlain({ ...record(), refreshToken: "" }), KEY),
      "RECORD_WITHOUT_REFRESH_TOKEN",
    ).toEqual({ ok: false, reason: "token_malformed" });
    expect(
      await openGoogleToken(await sealedPlain({ ...record(), connectedAt: "yesterday" }), KEY),
      "RECORD_WITH_A_BAD_DATE",
    ).toEqual({ ok: false, reason: "token_malformed" });
    expect(await openGoogleToken(await sealedPlain("Argos"), KEY), "RECORD_NOT_AN_OBJECT").toEqual({
      ok: false,
      reason: "token_malformed",
    });
  });

  test("google: the key secret must be set and hold at least 32 characters; a record the schema refuses is never sealed", async () => {
    expect(googleTokenKeyProblem(undefined), "KEY_UNSET").toBe("token_key_unset");
    expect(googleTokenKeyProblem(""), "KEY_EMPTY").toBe("token_key_unset");
    expect(googleTokenKeyProblem("a".repeat(31)), "KEY_SHORT").toBe("token_key_short");
    expect(googleTokenKeyProblem("a".repeat(32)), "KEY_LONG_ENOUGH").toBeNull();
    // Characters, not bytes: 31 two-byte characters are still short.
    expect(googleTokenKeyProblem("é".repeat(31)), "KEY_COUNTED_IN_CHARACTERS").toBe(
      "token_key_short",
    );
    await expect(
      sealGoogleToken(record(), "a".repeat(31)),
      "SHORT_KEY_SEALS_NOTHING",
    ).rejects.toThrow("token_key_short");
    await expect(
      sealGoogleToken({ ...record(), refreshToken: "" }, KEY),
      "INVALID_RECORD_SEALS_NOTHING",
    ).rejects.toThrow();
  });
});

describe("google token: the file", () => {
  test("google: the token is never written unencrypted: a marker in the refresh token is in no file of the home and in no byte written", async () => {
    const dir = home();
    const written: Buffer[] = [];
    const real = fs.writeSync;
    const spy = spyOn(fs, "writeSync").mockImplementation(((
      fd: number,
      buffer: unknown,
      ...rest: unknown[]
    ) => {
      written.push(Buffer.from(typeof buffer === "string" ? buffer : (buffer as Uint8Array)));
      return Reflect.apply(real, fs, [fd, buffer, ...rest]);
    }) as typeof fs.writeSync);
    try {
      await writeGoogleTokenFile(dir, record(), KEY);
      await writeGoogleTokenFile(dir, record({ clientSecret: undefined }), KEY);
    } finally {
      spy.mockRestore();
    }
    // The control: the scan finds the marker where it is, so a miss means something.
    expect(holdsMarker(JSON.stringify(record())), "MARKER_SCAN_CONTROL").toBe(true);
    expect(
      holdsMarker(Buffer.from(JSON.stringify(record())).toString("base64")),
      "MARKER_BASE64_SCAN_CONTROL",
    ).toBe(true);
    expect(written.length, "WRITES_OBSERVED").toBeGreaterThan(0);
    expect(
      written.filter((bytes) => holdsMarker(bytes)),
      "NO_WRITE_HOLDS_THE_MARKER",
    ).toEqual([]);
    expect(readdirSync(dir), "ONLY_THE_TOKEN_FILE_REMAINS").toEqual([GOOGLE_TOKEN_FILE]);
    expect(
      files(dir).filter((path) => holdsMarker(readFileSync(path))),
      "NO_FILE_HOLDS_THE_MARKER",
    ).toEqual([]);
    expect(
      (statSync(join(dir, GOOGLE_TOKEN_FILE)).mode & 0o777).toString(8),
      "TOKEN_FILE_MODE",
    ).toBe("600");
    expect(await readGoogleTokenFile(dir, KEY), "WRITTEN_FILE_OPENS").toEqual({
      ok: true,
      record: record({ clientSecret: undefined }),
    });
  });

  test("google: a write is atomic: 0600 whatever the umask, the previous file kept when sealing fails, and no temporary file left", async () => {
    const dir = home();
    const previous = process.umask(0o277);
    try {
      await writeGoogleTokenFile(dir, record(), KEY);
    } finally {
      process.umask(previous);
    }
    expect(
      (statSync(join(dir, GOOGLE_TOKEN_FILE)).mode & 0o777).toString(8),
      "MODE_0600_UNDER_A_NARROW_UMASK",
    ).toBe("600");
    const before = readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8");
    await expect(
      writeGoogleTokenFile(dir, { ...record(), clientId: "" }, KEY),
      "REFUSED_RECORD_THROWS",
    ).rejects.toThrow();
    await expect(
      writeGoogleTokenFile(dir, record(), "short"),
      "SHORT_KEY_THROWS",
    ).rejects.toThrow();
    expect(readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8"), "PREVIOUS_FILE_KEPT").toBe(before);
    // A rename that fails leaves the previous file and removes its temporary file.
    const rename = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("EIO: the loom snapped"), { code: "EIO" });
    });
    try {
      await expect(
        writeGoogleTokenFile(dir, record({ refreshToken: "1//another" }), KEY),
        "FAILED_RENAME_THROWS",
      ).rejects.toThrow("loom");
    } finally {
      rename.mockRestore();
    }
    expect(readdirSync(dir), "NO_TEMPORARY_FILE_LEFT").toEqual([GOOGLE_TOKEN_FILE]);
    expect(
      readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8"),
      "PREVIOUS_FILE_KEPT_AFTER_A_FAILED_RENAME",
    ).toBe(before);
    // A rewrite seals afresh.
    await writeGoogleTokenFile(dir, record(), KEY);
    expect(
      JSON.parse(readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8")).kdf.salt,
      "REWRITE_SEALS_AFRESH",
    ).not.toBe(JSON.parse(before).kdf.salt);
  });

  test("google: a write runs write, fsync(file), close, rename, fsync(dir) in order; a failed file sync keeps the previous file; a failed directory sync after the rename does not throw", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const steps: string[] = [];
    const kinds = new Map<number, string>();
    const ops = (fail?: string): GoogleTokenFileOperations => ({
      openSync: (path, flags, mode) => {
        const fd = fs.openSync(path, flags, mode);
        kinds.set(fd, path === dir ? "dir" : "file");
        steps.push(`open:${kinds.get(fd)}`);
        return fd;
      },
      fchmodSync: (fd, mode) => {
        steps.push("fchmod");
        fs.fchmodSync(fd, mode);
      },
      writeSync: (fd, buffer, offset, length) => {
        if (steps.at(-1) !== "write") steps.push("write");
        return fs.writeSync(fd, buffer, offset, length);
      },
      fsyncSync: (fd) => {
        const step = `fsync:${kinds.get(fd)}`;
        steps.push(step);
        if (step === fail) throw Object.assign(new Error("EIO: the loom snapped"), { code: "EIO" });
        fs.fsyncSync(fd);
      },
      closeSync: (fd) => {
        steps.push(`close:${kinds.get(fd)}`);
        fs.closeSync(fd);
      },
      renameSync: (from, to) => {
        steps.push("rename");
        fs.renameSync(from, to);
      },
      unlinkSync: (path) => {
        steps.push("unlink");
        fs.unlinkSync(path);
      },
    });
    await writeGoogleTokenFile(dir, record({ refreshToken: "1//ordered" }), KEY, ops());
    expect(steps, "WRITE_ORDER").toEqual([
      "open:file",
      "fchmod",
      "write",
      "fsync:file",
      "close:file",
      "rename",
      "open:dir",
      "fsync:dir",
      "close:dir",
    ]);
    expect(await readGoogleTokenFile(dir, KEY), "ORDERED_WRITE_LANDS").toEqual({
      ok: true,
      record: record({ refreshToken: "1//ordered" }),
    });
    const kept = readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8");
    steps.length = 0;
    await expect(
      writeGoogleTokenFile(dir, record({ refreshToken: "1//unsynced" }), KEY, ops("fsync:file")),
      "FAILED_FILE_SYNC_THROWS",
    ).rejects.toThrow("loom");
    expect(steps, "NO_RENAME_AFTER_A_FAILED_FILE_SYNC").toEqual([
      "open:file",
      "fchmod",
      "write",
      "fsync:file",
      "close:file",
      "unlink",
    ]);
    expect(
      readFileSync(join(dir, GOOGLE_TOKEN_FILE), "utf8"),
      "PREVIOUS_FILE_KEPT_AFTER_A_FAILED_FILE_SYNC",
    ).toBe(kept);
    expect(readdirSync(dir), "TEMPORARY_REMOVED_AFTER_A_FAILED_FILE_SYNC").toEqual([
      GOOGLE_TOKEN_FILE,
    ]);
    // After the rename the new file is in place: a failed directory sync is not a failed write.
    const replaced = await writeGoogleTokenFile(
      dir,
      record({ refreshToken: "1//replaced" }),
      KEY,
      ops("fsync:dir"),
    ).then(
      () => "resolved",
      (error: unknown) => `threw ${String(error)}`,
    );
    expect(replaced, "FAILED_DIRECTORY_SYNC_DOES_NOT_THROW").toBe("resolved");
    expect(await readGoogleTokenFile(dir, KEY), "REPLACED_DESPITE_A_FAILED_DIRECTORY_SYNC").toEqual(
      { ok: true, record: record({ refreshToken: "1//replaced" }) },
    );
    expect(readdirSync(dir), "NOTHING_LEFT_BEHIND").toEqual([GOOGLE_TOKEN_FILE]);
  });

  test("google: a read answers missing, unreadable or malformed with its reason, follows no link and blocks on no FIFO", async () => {
    const dir = home();
    expect(await readGoogleTokenFile(dir, KEY), "MISSING").toEqual({
      ok: false,
      reason: "token_missing",
    });
    const elsewhere = home();
    await writeGoogleTokenFile(elsewhere, record(), KEY);
    symlinkSync(join(elsewhere, GOOGLE_TOKEN_FILE), join(dir, GOOGLE_TOKEN_FILE));
    expect(await readGoogleTokenFile(dir, KEY), "LINK_NOT_FOLLOWED").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    rmSync(join(dir, GOOGLE_TOKEN_FILE));
    expect(Bun.spawnSync(["mkfifo", join(dir, GOOGLE_TOKEN_FILE)]).exitCode, "FIFO_MADE").toBe(0);
    expect(await readGoogleTokenFile(dir, KEY), "FIFO_REFUSED_WITHOUT_BLOCKING").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    rmSync(join(dir, GOOGLE_TOKEN_FILE));
    mkdirSync(join(dir, GOOGLE_TOKEN_FILE));
    expect(await readGoogleTokenFile(dir, KEY), "DIRECTORY_REFUSED").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    rmSync(join(dir, GOOGLE_TOKEN_FILE), { recursive: true });
    writeFileSync(join(dir, GOOGLE_TOKEN_FILE), "x".repeat(64 * 1024 + 1), { mode: 0o600 });
    expect(await readGoogleTokenFile(dir, KEY), "OVERSIZED_REFUSED").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    writeFileSync(join(dir, GOOGLE_TOKEN_FILE), Buffer.from([0xff, 0xfe, 0x7b]), { mode: 0o600 });
    expect(await readGoogleTokenFile(dir, KEY), "NOT_UTF8_REFUSED").toEqual({
      ok: false,
      reason: "token_malformed",
    });
    if (process.getuid?.() !== 0) {
      await writeGoogleTokenFile(dir, record(), KEY);
      chmodSync(join(dir, GOOGLE_TOKEN_FILE), 0o000);
      expect(await readGoogleTokenFile(dir, KEY), "UNREADABLE").toEqual({
        ok: false,
        reason: "token_unreadable",
      });
    }
  });

  test("google: a reader reads again when the file changes during decryption, gives up with token_unreadable after 3 changing attempts, and answers token_missing for a file that vanished", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    // Each decryption runs whatever the test queued for it first: a rewrite or a removal of the file.
    const during: (() => Promise<void> | void)[] = [];
    let decryptions = 0;
    const real = envelope.openGoogleToken;
    const spy = spyOn(envelope, "openGoogleToken").mockImplementation(
      async (...args: Parameters<typeof real>) => {
        decryptions++;
        await during.shift()?.();
        return real(...args);
      },
    );
    try {
      let rewrites = 0;
      const rewrite = () =>
        writeGoogleTokenFile(dir, record({ refreshToken: `1//rewoven-${++rewrites}` }), KEY);
      during.push(rewrite);
      const reader = createGoogleTokenReader();
      const changedOnce = await reader.read(dir, KEY);
      expect(
        [decryptions, changedOnce.ok && changedOnce.record.refreshToken],
        "CHANGED_ONCE_READ_AGAIN",
      ).toEqual([2, "1//rewoven-1"]);
      // The answer whose file held still is the one kept: the next read decrypts nothing.
      expect([(await reader.read(dir, KEY)).ok, decryptions], "HELD_ANSWER_CACHED").toEqual([
        true,
        2,
      ]);
      decryptions = 0;
      during.push(rewrite, rewrite, rewrite, rewrite);
      expect(await createGoogleTokenReader().read(dir, KEY), "KEEPS_CHANGING").toEqual({
        ok: false,
        reason: "token_unreadable",
      });
      expect([decryptions, GOOGLE_TOKEN_READ_ATTEMPTS], "GIVES_UP_AFTER_3_ATTEMPTS").toEqual([
        3, 3,
      ]);
      during.length = 0;
      during.push(() => rmSync(join(dir, GOOGLE_TOKEN_FILE)));
      expect(await createGoogleTokenReader().read(dir, KEY), "VANISHED_DURING_DECRYPTION").toEqual({
        ok: false,
        reason: "token_missing",
      });
    } finally {
      spy.mockRestore();
    }
  });

  test("google: a reader forgotten while it decrypts answers nothing, and opens, decrypts and looks at the file no more (#5594)", async () => {
    const dir = home(),
      path = join(dir, GOOGLE_TOKEN_FILE);
    await writeGoogleTokenFile(dir, record(), KEY);
    let release!: () => void, entered!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
      }),
      decrypting = new Promise<void>((resolve) => {
        entered = resolve;
      });
    let decryptions = 0;
    const real = envelope.openGoogleToken;
    const decrypt = spyOn(envelope, "openGoogleToken").mockImplementation(
      async (...args: Parameters<typeof real>) => {
        // The first decryption is held until the test releases it.
        if (decryptions++ === 0) {
          entered();
          await held;
        }
        return real(...args);
      },
    );
    // What the reader does with the token file itself: each open and each look at it.
    const opens: string[] = [],
      looks: string[] = [];
    const open = fs.openSync,
      look = fs.lstatSync;
    const opening = spyOn(fs, "openSync").mockImplementation(((
      file: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (file === path) opens.push("open");
      return Reflect.apply(open, fs, [file, ...rest]);
    }) as typeof fs.openSync);
    const looking = spyOn(fs, "lstatSync").mockImplementation(((
      file: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (file === path) looks.push("look");
      return Reflect.apply(look, fs, [file, ...rest]);
    }) as typeof fs.lstatSync);
    const reader = createGoogleTokenReader();
    try {
      const pending = reader.read(dir, KEY);
      await decrypting;
      // Disconnect forgets the reader while it decrypts, and the file is replaced meanwhile.
      reader.forget();
      await writeGoogleTokenFile(dir, record({ refreshToken: "1//rewoven-after-the-forget" }), KEY);
      release();
      expect(await pending, "GOOGLE_FORGOTTEN_READ_ANSWERS_NOTHING").toEqual({
        ok: false,
        reason: "token_changed",
      });
      expect(
        { opens: opens.length, decryptions, looks: looks.length },
        "GOOGLE_FORGOTTEN_READ_OPENS_NOTHING_MORE",
      ).toEqual({ opens: 1, decryptions: 1, looks: 0 });
    } finally {
      decrypt.mockRestore();
      opening.mockRestore();
      looking.mockRestore();
    }
    // It kept nothing: the next read opens the file as it is now.
    const next = await reader.read(dir, KEY);
    expect(next.ok && next.record.refreshToken, "the next read opens the file as it is now").toBe(
      "1//rewoven-after-the-forget",
    );
    // That read primed the cache. Forgotten again, with the file left as it is, the reader keeps
    // nothing either: the next read decrypts the file again instead of answering what it held (#5612).
    let decrypted = 0;
    const counting = spyOn(envelope, "openGoogleToken").mockImplementation(
      async (...args: Parameters<typeof real>) => {
        decrypted++;
        return real(...args);
      },
    );
    try {
      expect(
        [(await reader.read(dir, KEY)).ok, decrypted],
        "a primed reader answers from its cache",
      ).toEqual([true, 0]);
      reader.forget();
      const forgotten = await reader.read(dir, KEY);
      expect(
        [forgotten.ok && forgotten.record.refreshToken, decrypted],
        "GOOGLE_FORGOTTEN_READ_KEEPS_NOTHING",
      ).toEqual(["1//rewoven-after-the-forget", 1]);
    } finally {
      counting.mockRestore();
    }
  });

  test("google: a reader decrypts again only when the file or the key changed", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const reader = createGoogleTokenReader();
    const first = await reader.read(dir, KEY),
      again = await reader.read(dir, KEY);
    expect(first.ok && again.ok && first.record === again.record, "SAME_FILE_SAME_ANSWER").toBe(
      true,
    );
    expect(await reader.read(dir, OTHER_KEY), "OTHER_KEY_OPENS_AGAIN").toEqual({
      ok: false,
      reason: "token_key_mismatch",
    });
    await writeGoogleTokenFile(dir, record({ refreshToken: "1//rewoven" }), KEY);
    const rewritten = await reader.read(dir, KEY);
    expect(rewritten.ok && rewritten.record.refreshToken, "REWRITTEN_FILE_OPENS_AGAIN").toBe(
      "1//rewoven",
    );
  });
});

describe("google token: one refresh", () => {
  test("google: a refresh POSTs the stored refresh token and client as a form to Google's token endpoint", async () => {
    const google = endpoint(granted("ya29.loom-1"), granted("ya29.loom-2"));
    expect(await refreshGoogleAccessToken(record(), { fetch: google.fetch }), "GRANTED").toEqual({
      ok: true,
      accessToken: "ya29.loom-1",
      expiresInMs: 3_599_000,
      refreshToken: null,
    });
    const [call] = google.calls;
    expect(call!.url, "TOKEN_ENDPOINT").toBe("https://oauth2.googleapis.com/token");
    expect(GOOGLE_TOKEN_ENDPOINT).toBe(call!.url);
    expect(
      {
        method: call!.init.method,
        redirect: call!.init.redirect,
        type: new Headers(call!.init.headers).get("content-type"),
      },
      "FORM_POST",
    ).toEqual({
      method: "POST",
      redirect: "error",
      type: "application/x-www-form-urlencoded",
    });
    expect([...call!.form.entries()], "FORM_FIELDS").toEqual([
      ["grant_type", "refresh_token"],
      ["client_id", "ithaca-client.apps.example.com"],
      ["client_secret", "GOCSPX-telemachus-client-secret"],
      ["refresh_token", MARKER],
    ]);
    await refreshGoogleAccessToken(record({ clientSecret: undefined }), { fetch: google.fetch });
    expect(google.calls[1]!.form.has("client_secret"), "NO_SECRET_WHEN_NONE_STORED").toBe(false);
  });

  test("google: invalid_grant is revoked; every other OAuth error keeps its own reason; a 5xx, a 429, a lost connection or a timeout is refresh_unavailable", async () => {
    const rows: [string, () => Response | Promise<Response>, GoogleRefreshFailure][] = [
      ["invalid_grant", refused("invalid_grant"), "revoked"],
      ["invalid_grant as 401", refused("invalid_grant", 401), "revoked"],
      ["invalid_client", refused("invalid_client", 401), "oauth_invalid_client"],
      ["unauthorized_client", refused("unauthorized_client"), "oauth_unauthorized_client"],
      ["invalid_request", refused("invalid_request"), "oauth_invalid_request"],
      ["invalid_scope", refused("invalid_scope"), "oauth_invalid_scope"],
      ["an unknown error", refused("suitors_at_the_gate"), "oauth_error"],
      ["a 403 with no body", () => new Response(null, { status: 403 }), "oauth_error"],
      ["a 500", () => new Response("down", { status: 500 }), "refresh_unavailable"],
      ["a 503 naming invalid_grant", refused("invalid_grant", 503), "refresh_unavailable"],
      ["a 429", () => new Response(null, { status: 429 }), "refresh_unavailable"],
      [
        "a lost connection",
        () => {
          throw new TypeError("connection reset by the sea");
        },
        "refresh_unavailable",
      ],
      ["no access token", () => Response.json({ expires_in: 3599 }), "refresh_malformed"],
      ["a token with a space", granted("ya29.loom 1"), "refresh_malformed"],
      ["a negative lifetime", granted("ya29.loom", -1), "refresh_malformed"],
      [
        "another token type",
        granted("ya29.loom", 3599, { token_type: "MAC" }),
        "refresh_malformed",
      ],
      [
        "a body that is not JSON",
        () => new Response("<html>", { status: 200 }),
        "refresh_malformed",
      ],
    ];
    for (const [name, answer, reason] of rows) {
      expect(
        await refreshGoogleAccessToken(record(), { fetch: endpoint(answer).fetch }),
        name,
      ).toEqual({ ok: false, reason });
    }
    const hung: GoogleTokenFetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    const started = performance.now();
    expect(
      await refreshGoogleAccessToken(record(), { fetch: hung, timeoutMs: 50 }),
      "TIMEOUT",
    ).toEqual({ ok: false, reason: "refresh_unavailable" });
    expect(performance.now() - started, "TIMEOUT_BOUNDED").toBeLessThan(5_000);
    expect(
      await refreshGoogleAccessToken(record(), {
        fetch: endpoint(granted("ya29.loom", 3599, { refresh_token: "1//rewoven" })).fetch,
      }),
      "NEW_REFRESH_TOKEN_RETURNED",
    ).toEqual({
      ok: true,
      accessToken: "ya29.loom",
      expiresInMs: 3_599_000,
      refreshToken: "1//rewoven",
    });
  });
});

describe("google token: the session", () => {
  function session(dir: string, google: ReturnType<typeof endpoint>, clock = { now: 1_000_000 }) {
    const events: GoogleTokenEvent[] = [];
    const reader = createGoogleTokenReader();
    const loads = { count: 0 };
    const tokens = createGoogleTokenSession({
      load: async () => {
        const read = await reader.read(dir, KEY);
        loads.count++;
        return read;
      },
      fetch: google.fetch,
      now: () => clock.now,
      report: (event) => events.push(event),
    });
    return { tokens, events, clock, loads };
  }
  /** Odysseus reconnects the home to another account: another client grant, another identity. */
  const telemachus = () =>
    record({
      refreshToken: "1//telemachus-refresh-marker-pylos-0412",
      account: { email: "telemachus@example.com", subject: "110248495921238986421" },
    });

  test("google: the access token is refreshed only when less than five minutes are left, and a refresh keeps the stored refresh token", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const stored = readFileSync(join(dir, GOOGLE_TOKEN_FILE));
    const google = endpoint(granted("ya29.loom-1", 3600), granted("ya29.loom-2", 3600));
    const { tokens, clock } = session(dir, google);
    const issued = clock.now;
    expect(await tokens.accessToken(), "FIRST_TOKEN").toBe("ya29.loom-1");
    clock.now = issued + 3_600_000 - GOOGLE_REFRESH_MARGIN_MS - 1;
    expect(await tokens.accessToken(), "CACHED_OUTSIDE_THE_MARGIN").toBe("ya29.loom-1");
    expect(google.calls, "NO_REFRESH_OUTSIDE_THE_MARGIN").toHaveLength(1);
    clock.now = issued + 3_600_000 - GOOGLE_REFRESH_MARGIN_MS;
    expect(await tokens.accessToken(), "REFRESHED_INSIDE_THE_MARGIN").toBe("ya29.loom-2");
    expect(
      google.calls.map((call) => call.form.get("refresh_token")),
      "THE_STORED_REFRESH_TOKEN_EACH_TIME",
    ).toEqual([MARKER, MARKER]);
    expect(
      readFileSync(join(dir, GOOGLE_TOKEN_FILE)).equals(stored),
      "TOKEN_FILE_UNCHANGED_BY_A_REFRESH",
    ).toBe(true);
    expect(GOOGLE_REFRESH_MARGIN_MS).toBe(300_000);
  });

  test("google: concurrent callers share one refresh", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const gate = Promise.withResolvers<void>();
    // Enough answers for every caller, so a refresh per caller would succeed and only the count tells them apart.
    const google = endpoint(
      ...Array.from({ length: 5 }, () => async () => {
        await gate.promise;
        return granted("ya29.shared")();
      }),
    );
    const { tokens, loads } = session(dir, google);
    const pending = Array.from({ length: 5 }, () => tokens.accessToken());
    // Every caller has read the file and asked for a refresh before Google answers any.
    await until(
      () => loads.count >= 5,
      () => `${loads.count} of 5 callers read the file`,
      10_000,
    );
    await Bun.sleep(5);
    gate.resolve();
    expect(await Promise.all(pending), "EVERY_CALLER_GETS_THE_SHARED_TOKEN").toEqual(
      Array(5).fill("ya29.shared"),
    );
    expect(google.calls, "ONE_REFRESH_FOR_CONCURRENT_CALLERS").toHaveLength(1);
    // A caller's abort ends its own wait only, though both callers have joined the pending refresh.
    const slow = Promise.withResolvers<void>();
    const late = endpoint(async () => {
      await slow.promise;
      return granted("ya29.after-abort")();
    });
    const other = session(dir, late);
    const controller = new AbortController();
    const aborted = other.tokens.accessToken(controller.signal).then(
      () => "resolved",
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    const kept = other.tokens.accessToken();
    await until(
      () => other.loads.count >= 2 && late.calls.length >= 1,
      () => `${other.loads.count} loads, ${late.calls.length} refreshes`,
      10_000,
    );
    await Bun.sleep(5);
    expect(
      [other.loads.count, late.calls.length],
      "BOTH_CALLERS_JOINED_THE_PENDING_REFRESH",
    ).toEqual([2, 1]);
    controller.abort();
    expect(
      await Promise.race([aborted, Bun.sleep(2_000).then(() => "still waiting")]),
      "ABORTED_CALLER_CANCELLED_BEFORE_GOOGLE_ANSWERS",
    ).toBe("cancelled");
    slow.resolve();
    expect(await kept, "OTHER_CALLER_KEEPS_THE_SHARED_REFRESH").toBe("ya29.after-abort");
    expect(late.calls).toHaveLength(1);
  });

  test("google: invalid_grant records revoked, and every later call fails without contacting Google", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(refused("invalid_grant"));
    const { tokens, events } = session(dir, google);
    const reason = (pending: Promise<unknown>) =>
      pending.then(
        () => "resolved",
        (error: unknown) =>
          error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
      );
    expect(await reason(tokens.accessToken()), "REFUSED_REFRESH_IS_REVOKED").toBe("revoked");
    expect(tokens.revoked(), "REVOKED_RECORDED").toBe(true);
    for (let call = 0; call < 3; call++)
      expect(await reason(tokens.accessToken()), `LATER_CALL_REVOKED: ${call}`).toBe("revoked");
    expect(await tokens.onInvalidToken(), "INVALID_TOKEN_AFTER_REVOCATION_IS_REVOKED").toBe(true);
    expect(google.calls, "NO_CALL_TO_GOOGLE_AFTER_REVOCATION").toHaveLength(1);
    expect(events, "REVOCATION_REPORTED").toEqual([{ kind: "revoked" }]);
    expect(existsSync(join(dir, GOOGLE_TOKEN_FILE)), "STATE_KEPT").toBe(true);
  });

  test("google: a rejected token forces a refresh: true only when it is refused as revoked, false with a fresh token, and a failure fails the call and records nothing", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(
      granted("ya29.first"),
      granted("ya29.fresh"),
      () => new Response(null, { status: 503 }),
      refused("invalid_client", 401),
      granted("ya29.recovered"),
      refused("invalid_grant"),
    );
    const { tokens } = session(dir, google);
    expect(await tokens.accessToken(), "FIRST").toBe("ya29.first");
    expect(await tokens.onInvalidToken(), "FRESH_TOKEN_IS_NOT_REVOCATION").toBe(false);
    expect(await tokens.accessToken(), "REJECTED_TOKEN_DISCARDED").toBe("ya29.fresh");
    const failure = (pending: Promise<unknown>) =>
      pending.then(
        (value) => `resolved ${String(value)}`,
        (error: unknown) => (error as GoogleTokenError).reason,
      );
    expect(await failure(tokens.onInvalidToken()), "TRANSIENT_FAILURE_FAILS_THE_CALL").toBe(
      "refresh_unavailable",
    );
    expect(tokens.revoked(), "TRANSIENT_FAILURE_RECORDS_NOTHING").toBe(false);
    expect(await failure(tokens.onInvalidToken()), "OTHER_OAUTH_ERROR_FAILS_THE_CALL").toBe(
      "oauth_invalid_client",
    );
    expect(tokens.revoked(), "OTHER_OAUTH_ERROR_IS_NOT_REVOCATION").toBe(false);
    expect(await tokens.accessToken(), "NEXT_CALL_TRIES_AGAIN").toBe("ya29.recovered");
    expect(await tokens.onInvalidToken(), "REFUSED_REFRESH_IS_REVOCATION").toBe(true);
    expect(tokens.revoked()).toBe(true);
    expect(google.calls).toHaveLength(6);
  });

  test("google: a new refresh token from Google is held in memory for its grant and sent on that grant's next refresh, reported once; a token file that does not open names its reason", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const stored = readFileSync(join(dir, GOOGLE_TOKEN_FILE));
    const google = endpoint(
      granted("ya29.loom", 3600, { refresh_token: "1//rewoven" }),
      granted("ya29.next", 3600, { refresh_token: "1//rewoven-again" }),
      granted("ya29.third", 3600),
    );
    const { tokens, events, clock } = session(dir, google);
    expect(await tokens.accessToken(), "FIRST").toBe("ya29.loom");
    expect(readFileSync(join(dir, GOOGLE_TOKEN_FILE)).equals(stored), "ROTATION_NOT_WRITTEN").toBe(
      true,
    );
    expect(await tokens.accessToken(), "NO_SECOND_REFRESH_FOR_A_ROTATION").toBe("ya29.loom");
    clock.now += 3_600_000;
    expect(await tokens.accessToken(), "SECOND").toBe("ya29.next");
    clock.now += 3_600_000;
    expect(await tokens.accessToken(), "THIRD").toBe("ya29.third");
    expect(
      google.calls.map((call) => call.form.get("refresh_token")),
      "ROTATED_TOKEN_SENT_ON_THE_GRANTS_NEXT_REFRESH",
    ).toEqual([MARKER, "1//rewoven", "1//rewoven-again"]);
    expect(
      events.filter((event) => event.kind === "refresh_token_rotated"),
      "ROTATION_REPORTED_ONCE_PER_GRANT",
    ).toEqual([{ kind: "refresh_token_rotated" }]);
    expect(JSON.stringify(events), "ROTATION_EVENTS_CARRY_NO_TOKEN").not.toContain("rewoven");
    expect(readFileSync(join(dir, GOOGLE_TOKEN_FILE)).equals(stored), "FILE_NEVER_WRITTEN").toBe(
      true,
    );
    // No file, or one sealed with another key: the reason, and no request.
    const empty = home();
    const none = endpoint();
    const missing = createGoogleTokenSession({
      load: () => readGoogleTokenFile(empty, KEY),
      fetch: none.fetch,
    });
    await expect(missing.accessToken(), "MISSING_FILE_REASON").rejects.toMatchObject({
      reason: "token_missing",
    });
    const wrong = createGoogleTokenSession({
      load: () => readGoogleTokenFile(dir, OTHER_KEY),
      fetch: none.fetch,
    });
    await expect(wrong.accessToken(), "WRONG_KEY_REASON").rejects.toMatchObject({
      reason: "token_key_mismatch",
    });
    expect(none.calls, "NO_REQUEST_WITHOUT_A_RECORD").toEqual([]);
  });

  test("google: a restart (a fresh session over the same file) sends the stored refresh token again", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(
      granted("ya29.before", 3600, { refresh_token: "1//rewoven" }),
      granted("ya29.after", 3600),
    );
    expect(await session(dir, google).tokens.accessToken(), "BEFORE_THE_RESTART").toBe(
      "ya29.before",
    );
    expect(await session(dir, google).tokens.accessToken(), "AFTER_THE_RESTART").toBe("ya29.after");
    expect(
      google.calls.map((call) => call.form.get("refresh_token")),
      "RESTART_SENDS_THE_STORED_TOKEN",
    ).toEqual([MARKER, MARKER]);
  });

  test("google: a cached token is not used once the file holds another grant, and the next refresh runs with the new record", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(granted("ya29.odysseus"), granted("ya29.telemachus"));
    const { tokens } = session(dir, google);
    expect(await tokens.accessToken(), "FIRST_ACCOUNT_TOKEN").toBe("ya29.odysseus");
    await writeGoogleTokenFile(dir, telemachus(), KEY);
    expect(await tokens.accessToken(), "RECONNECTED_ACCOUNT_TOKEN").toBe("ya29.telemachus");
    expect(
      google.calls.map((call) => call.form.get("refresh_token")),
      "NEW_RECORD_REFRESHED",
    ).toEqual([MARKER, telemachus().refreshToken]);
    expect(await tokens.accessToken(), "NEW_GRANT_TOKEN_CACHED").toBe("ya29.telemachus");
    expect(google.calls, "NO_FURTHER_REFRESH").toHaveLength(2);
  });

  /** Odysseus connects the same account again: the same client and refresh token, a newer connection. */
  const reconnected = () => record({ connectedAt: "2026-07-12T10:00:00.000Z" });

  test("google: each token names the connection it was issued under, refreshed or cached, and a reconnect with the same grant is refreshed again and names the new one (#5563)", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(granted("ya29.odysseus"), granted("ya29.odysseus-again"));
    const { tokens } = session(dir, google);
    const named: string[] = [];
    const issued = (held: GoogleTokenRecord) => {
      named.push(`${held.account.email} ${held.connectedAt}`);
    };
    expect(await tokens.accessToken(undefined, undefined, issued), "ISSUED_REFRESHED_TOKEN").toBe(
      "ya29.odysseus",
    );
    expect(await tokens.accessToken(undefined, undefined, issued), "ISSUED_CACHED_TOKEN").toBe(
      "ya29.odysseus",
    );
    await writeGoogleTokenFile(dir, reconnected(), KEY);
    // The cached token was issued under the earlier connection: it is not handed out under the new one.
    expect(await tokens.accessToken(undefined, undefined, issued), "ISSUED_RECONNECTED_TOKEN").toBe(
      "ya29.odysseus-again",
    );
    expect(
      google.calls.map((call) => call.form.get("refresh_token")),
      "ISSUED_RECONNECT_REFRESHED_SAME_GRANT",
    ).toEqual([MARKER, MARKER]);
    expect(
      await tokens.accessToken(undefined, undefined, issued),
      "ISSUED_RECONNECTED_CACHED",
    ).toBe("ya29.odysseus-again");
    const [earlier, later] = [record(), reconnected()].map(
      (held) => `${held.account.email} ${held.connectedAt}`,
    );
    expect(named, "ISSUED_NAMES_EACH_TOKENS_CONNECTION").toEqual([earlier, earlier, later, later]);
  });

  test("google: a token whose refresh was pending when the same account was connected again is not handed out, and a caller of the new connection refreshes for it (#5563)", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const answer = Promise.withResolvers<void>();
    const google = endpoint(async () => {
      await answer.promise;
      return granted("ya29.odysseus")();
    }, granted("ya29.odysseus-again"));
    const { tokens, loads } = session(dir, google);
    const named: string[] = [];
    const issued = (held: GoogleTokenRecord) => {
      named.push(held.connectedAt);
    };
    const pending = tokens.accessToken(undefined, undefined, issued).then(
      (token) => `handed out ${token}`,
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    await untilCount(() => google.calls.length, 1);
    await writeGoogleTokenFile(dir, reconnected(), KEY);
    // A caller of the new connection, once it has read the file, does not join the earlier connection's refresh: it runs its own.
    const joining = tokens.accessToken(undefined, undefined, issued);
    await until(
      () => loads.count >= 2,
      () => `${loads.count} of 2 loads`,
      10_000,
    );
    answer.resolve();
    expect(await pending, "SAME_GRANT_RECONNECTED_MID_FLIGHT").toBe("token_changed");
    expect(await joining, "SAME_GRANT_JOINS_NO_EARLIER_REFRESH").toBe("ya29.odysseus-again");
    expect([google.calls.length, named], "SAME_GRANT_NEW_CONNECTION_NAMED").toEqual([
      2,
      [reconnected().connectedAt],
    ]);
  });

  test("google: a deleted token file fails the next call as token_missing, even with a cached token", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(granted("ya29.odysseus"));
    const { tokens } = session(dir, google);
    expect(await tokens.accessToken(), "TOKEN_BEFORE_DISCONNECT").toBe("ya29.odysseus");
    rmSync(join(dir, GOOGLE_TOKEN_FILE));
    const reason = (pending: Promise<unknown>) =>
      pending.then(
        () => "resolved",
        (error: unknown) => (error as GoogleTokenError).reason,
      );
    expect(await reason(tokens.accessToken()), "CACHED_TOKEN_NOT_HANDED_OUT_WITHOUT_A_FILE").toBe(
      "token_missing",
    );
    expect(await reason(tokens.onInvalidToken()), "NO_REFRESH_WITHOUT_A_FILE").toBe(
      "token_missing",
    );
    expect(google.calls, "ONE_REFRESH_IN_ALL").toHaveLength(1);
  });

  test("google: a revocation clears when the file holds a new grant; the same grant, rewritten, stays revoked without a fetch", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const google = endpoint(refused("invalid_grant"), granted("ya29.telemachus"));
    const { tokens, events } = session(dir, google);
    const reason = (pending: Promise<unknown>) =>
      pending.then(
        () => "resolved",
        (error: unknown) => (error as GoogleTokenError).reason,
      );
    expect(await reason(tokens.accessToken()), "REVOKED").toBe("revoked");
    // Rewritten with the same grant (a fresh salt and IV): still revoked, and Google is not asked.
    await writeGoogleTokenFile(dir, record(), KEY);
    expect(await reason(tokens.accessToken()), "SAME_GRANT_STAYS_REVOKED").toBe("revoked");
    expect(await tokens.onInvalidToken(), "SAME_GRANT_INVALID_TOKEN_IS_REVOKED").toBe(true);
    expect(google.calls, "NO_FETCH_FOR_THE_REVOKED_GRANT").toHaveLength(1);
    expect(
      [tokens.revoked(), tokens.revoked(record()), tokens.revoked(telemachus())],
      "REVOKED_BY_GRANT",
    ).toEqual([true, true, false]);
    await writeGoogleTokenFile(dir, telemachus(), KEY);
    expect(
      await tokens
        .accessToken()
        .catch((error: unknown) => `refused: ${(error as GoogleTokenError).reason}`),
      "NEW_GRANT_CLEARS_THE_REVOCATION",
    ).toBe("ya29.telemachus");
    // Cleared for the grant the file holds; the refused grant itself stays refused.
    expect(
      [tokens.revoked(), tokens.revoked(telemachus()), tokens.revoked(record())],
      "REVOCATION_CLEARED",
    ).toEqual([false, false, true]);
    expect(
      events.map((event) => event.kind),
      "CLEARING_REPORTED",
    ).toEqual(["revoked", "revocation_cleared", "refreshed"]);
  });

  /** Waits until `count()` reaches `at`, so a test acts while a refresh is pending. */
  async function untilCount(count: () => number, at: number) {
    await until(
      () => count() >= at,
      () => `${count()} of ${at}`,
      10_000,
    );
    expect(count(), "PENDING_STATE_REACHED").toBe(at);
  }
  const reasonOf = (pending: Promise<unknown>) =>
    pending.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof GoogleTokenError ? error.reason : `threw ${String(error)}`,
    );

  for (const outcome of ["rotates", "is refused"] as const)
    for (const order of ["the new grant's first", "the obsolete grant's first"] as const) {
      test(`google: a pending refresh of grant A that ${outcome} after a reconnect to B never touches B's cached token, refusal or rotation, ${order}`, async () => {
        const dir = home();
        await writeGoogleTokenFile(dir, record(), KEY);
        const obsolete = Promise.withResolvers<void>(),
          fresh = Promise.withResolvers<void>();
        const google = endpoint(
          async () => {
            await obsolete.promise;
            return outcome === "rotates"
              ? granted("ya29.odysseus", 3600, { refresh_token: "1//odysseus-rotated" })()
              : refused("invalid_grant")();
          },
          async () => {
            await fresh.promise;
            return granted("ya29.telemachus", 3600)();
          },
          granted("ya29.telemachus-2", 3600),
        );
        const { tokens, events, clock } = session(dir, google);
        const first = reasonOf(tokens.accessToken());
        await untilCount(() => google.calls.length, 1);
        await writeGoogleTokenFile(dir, telemachus(), KEY);
        const second = tokens.accessToken();
        await untilCount(() => google.calls.length, 2);
        for (const gate of order === "the new grant's first"
          ? [fresh, obsolete]
          : [obsolete, fresh]) {
          gate.resolve();
          await Bun.sleep(20);
        }
        // The obsolete caller is handed nothing: its grant is no longer the file's.
        expect([await first, await second], "EACH_CALLER_GETS_ITS_OWN_GRANTS_ANSWER").toEqual([
          outcome === "rotates" ? "token_changed" : "revoked",
          "ya29.telemachus",
        ]);
        expect([tokens.revoked(telemachus()), tokens.revoked(record())], "B_NOT_REFUSED").toEqual([
          false,
          outcome === "is refused",
        ]);
        expect(
          await tokens
            .accessToken()
            .catch((error: unknown) => `refused: ${(error as GoogleTokenError).reason}`),
          "B_CACHED_TOKEN_UNAFFECTED",
        ).toBe("ya29.telemachus");
        expect(google.calls, "NO_REFRESH_FOR_B").toHaveLength(2);
        expect(tokens.revoked(), "LOADED_GRANT_NOT_REFUSED").toBe(false);
        expect(
          events.filter((event) => event.kind === "revoked"),
          "OBSOLETE_REFUSAL_NOT_ANNOUNCED",
        ).toEqual([]);
        // B's own next refresh sends B's stored token: A's rotation is not B's.
        clock.now += 3_600_000;
        expect(await tokens.accessToken(), "B_REFRESHED").toBe("ya29.telemachus-2");
        expect(google.calls[2]!.form.get("refresh_token"), "B_ROTATION_UNAFFECTED").toBe(
          telemachus().refreshToken,
        );
      });
    }

  for (const order of ["the current grant's first", "the obsolete grant's first"] as const) {
    test(`google: a late refusal of an obsolete grant never replaces the current grant's revocation, ${order}`, async () => {
      const dir = home();
      await writeGoogleTokenFile(dir, record(), KEY);
      const obsolete = Promise.withResolvers<void>(),
        current = Promise.withResolvers<void>();
      const google = endpoint(
        async () => {
          await obsolete.promise;
          return refused("invalid_grant")();
        },
        async () => {
          await current.promise;
          return refused("invalid_grant")();
        },
      );
      const { tokens } = session(dir, google);
      const first = reasonOf(tokens.accessToken());
      await untilCount(() => google.calls.length, 1);
      await writeGoogleTokenFile(dir, telemachus(), KEY);
      const second = reasonOf(tokens.accessToken());
      await untilCount(() => google.calls.length, 2);
      for (const gate of order === "the current grant's first"
        ? [current, obsolete]
        : [obsolete, current]) {
        gate.resolve();
        await Bun.sleep(20);
      }
      expect([await first, await second], "BOTH_REFUSED").toEqual(["revoked", "revoked"]);
      expect(
        [tokens.revoked(), tokens.revoked(telemachus()), tokens.revoked(record())],
        "BOTH_GRANTS_STAY_REFUSED",
      ).toEqual([true, true, true]);
      expect(await reasonOf(tokens.accessToken()), "CURRENT_GRANT_STAYS_REVOKED").toBe("revoked");
      expect(google.calls, "NO_FURTHER_CALL_TO_GOOGLE").toHaveLength(2);
    });
  }

  test("google: a token whose refresh was pending when the token file was deleted is not handed out", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const answer = Promise.withResolvers<void>();
    const google = endpoint(async () => {
      await answer.promise;
      return granted("ya29.odysseus")();
    });
    const { tokens } = session(dir, google);
    const pending = tokens.accessToken().then(
      (token) => `handed out ${token}`,
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    await untilCount(() => google.calls.length, 1);
    rmSync(join(dir, GOOGLE_TOKEN_FILE));
    answer.resolve();
    expect(await pending, "DISCONNECTED_MID_FLIGHT").toBe("token_missing");
  });

  test("google: a token whose refresh was pending when the file was reconnected to another grant is not handed out, and the next call refreshes for the new grant", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const answer = Promise.withResolvers<void>();
    const google = endpoint(async () => {
      await answer.promise;
      return granted("ya29.odysseus")();
    }, granted("ya29.telemachus"));
    const { tokens } = session(dir, google);
    const pending = tokens.accessToken().then(
      (token) => `handed out ${token}`,
      (error: unknown) => (error as GoogleTokenError).reason,
    );
    await untilCount(() => google.calls.length, 1);
    await writeGoogleTokenFile(dir, telemachus(), KEY);
    answer.resolve();
    expect(await pending, "RECONNECTED_MID_FLIGHT").toBe("token_changed");
    expect(await tokens.accessToken(), "NEXT_CALL_FOR_THE_NEW_GRANT").toBe("ya29.telemachus");
    expect(google.calls[1]!.form.get("refresh_token"), "NEW_GRANT_REFRESHED").toBe(
      telemachus().refreshToken,
    );
  });

  test("google: through the MCP transport, each request carries the session's token, and a 401 with invalid_token refreshes and retries the read once", async () => {
    const dir = home();
    await writeGoogleTokenFile(dir, record(), KEY);
    const fake = fakeMcp({ steps: { list_labels: [{ status: 401 }] } });
    try {
      const google = endpoint(granted("ya29.before"), granted("ya29.after"));
      const { tokens } = session(dir, google);
      const client = createGoogleMcpClient({
        server: "gmail",
        account: "odysseus@example.com",
        fetch: fake.fetch,
        accessToken: (signal) => tokens.accessToken(signal),
        onInvalidToken: (signal) => tokens.onInvalidToken(signal),
      });
      const labels = await client.execute("gmail.labels.list", {});
      expect(labels.ok, JSON.stringify(labels)).toBe(true);
      expect(
        fake.requests.map((request) => [request.method, request.headers.get("authorization")]),
        "BEARER_ON_EVERY_REQUEST",
      ).toEqual([
        ["tools/list", "Bearer ya29.before"],
        ["tools/call", "Bearer ya29.before"],
        ["tools/call", "Bearer ya29.after"],
      ]);
      expect(tokens.revoked(), "A_401_ALONE_IS_NOT_REVOCATION").toBe(false);
    } finally {
      fake.stop();
    }
    const revokedFake = fakeMcp({ steps: { list_labels: [{ status: 401 }] } });
    try {
      const { tokens } = session(dir, endpoint(granted("ya29.before"), refused("invalid_grant")));
      const client = createGoogleMcpClient({
        server: "gmail",
        account: "odysseus@example.com",
        fetch: revokedFake.fetch,
        accessToken: (signal) => tokens.accessToken(signal),
        onInvalidToken: (signal) => tokens.onInvalidToken(signal),
      });
      expect(
        await client.execute("gmail.labels.list", {}),
        "REFUSED_REFRESH_AFTER_401_IS_REVOKED",
      ).toEqual({
        ok: false,
        error: expect.objectContaining({ code: "unavailable", reason: "revoked" }),
      });
      expect(tokens.revoked()).toBe(true);
      const after = revokedFake.requests.length;
      expect(await client.execute("gmail.labels.list", {}), "LATER_CALL_UNAVAILABLE").toEqual({
        ok: false,
        error: expect.objectContaining({ code: "unavailable" }),
      });
      expect(revokedFake.requests.length, "LATER_CALL_REACHES_NO_MCP_HOST").toBe(after);
    } finally {
      revokedFake.stop();
    }
  });
});

describe("google token: the module boundary", () => {
  const PACKAGE = resolve(import.meta.dir, "..");
  const TOKEN = join(PACKAGE, "src/google/token");
  test("google: the token module imports only its own files, the shared credential error, zod and Node built-ins", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const builtins = new Set(builtinModules);
    const outside = readdirSync(TOKEN)
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) =>
        transpiler.scanImports(readFileSync(join(TOKEN, name), "utf8")).flatMap(({ path }) => {
          // Only the session shares its error class with MCP. The operations import
          // guard also scans that class, keeping the shared definition runtime-free.
          if (name === "session.ts" && path === "../credential-error.js") return [];
          if (path.startsWith("."))
            return dirname(resolve(TOKEN, path)) === TOKEN ? [] : [`${name} -> ${path}`];
          return builtins.has(path.replace(/^node:/, "")) || path === "zod"
            ? []
            : [`${name} -> ${path}`];
        }),
      );
    expect(outside, "TOKEN_IMPORTS").toEqual([]);
    const google = join(PACKAGE, "src/google");
    const into = readdirSync(google)
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) =>
        transpiler
          .scanImports(readFileSync(join(google, name), "utf8"))
          .filter(({ path }) => path.includes("token"))
          .map(({ path }) => `${name} -> ${path}`),
      );
    expect(into, "OPERATIONS_DO_NOT_IMPORT_THE_TOKEN").toEqual([]);
    expect(relative(PACKAGE, TOKEN)).toBe("src/google/token");
    expect(lstatSync(join(TOKEN, "index.ts")).isFile()).toBe(true);
  });

  test("google: the export map serves its source to bun and its build to everything else, and gog has no entry point", () => {
    const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
    expect(manifest.exports["./internal/google-token"], "TOKEN_EXPORT").toEqual({
      bun: "./src/google/token/index.ts",
      types: "./dist/google/token/index.d.ts",
      default: "./dist/google/token/index.js",
    });
    expect(
      Object.keys(manifest.exports).filter((name) => name.includes("gog")),
      "NO_GOG_EXPORT",
    ).toEqual([]);
    expect(existsSync(join(PACKAGE, "src/google/gog")), "NO_GOG_SOURCE").toBe(false);
  });
});
