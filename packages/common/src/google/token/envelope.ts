/**
 * The Google token file's envelope (#4206; plan
 * [`docs/plans/google-workspace.md`](../../../../../docs/plans/google-workspace.md)
 * §10, "Hosted: an enforced boundary"): the refresh token, the OAuth client
 * and the connected account's identity, encrypted at rest with a key from a
 * host-only secret.
 *
 * The envelope is JSON:
 * `{ "v": 1, "kdf": { "alg": "scrypt", "N": 32768, "r": 8, "p": 1, "salt": <b64 16 bytes> }, "alg": "A256GCM", "iv": <b64 12 bytes>, "ct": <b64> }`.
 * The key is scrypt over the secret's UTF-8 bytes with the envelope's salt;
 * `ct` is AES-256-GCM's ciphertext with its 16-byte tag appended. The
 * additional authenticated data is the envelope without `ct`, serialised
 * canonically (keys sorted, no whitespace), so a changed header fails
 * authentication as a changed ciphertext does. Every seal draws a fresh salt
 * and IV. Only these exact parameters open: a header naming others is
 * `token_unsupported`, so a damaged file can never ask for an unbounded
 * key derivation.
 *
 * Opening never throws and never says more than its reason: a wrong key and
 * a changed byte are the same `token_key_mismatch`, because AES-GCM cannot
 * tell them apart.
 */
import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { z } from "zod";

/** The token file's name in its home. */
export const GOOGLE_TOKEN_FILE = "token.enc";
/** The shortest key secret accepted, in characters. `openssl rand -base64 32` gives 44. */
export const GOOGLE_TOKEN_KEY_MIN_LENGTH = 32;

/** The only key derivation and cipher an envelope may name. */
export const GOOGLE_TOKEN_KDF = Object.freeze({ alg: "scrypt", N: 32768, r: 8, p: 1 } as const);
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
// scrypt needs 128 * N * r bytes (32 MiB here) and a little more; Node's default cap is 32 MiB.
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** What the file holds once opened (plan §10). */
export const googleTokenRecordSchema = z.strictObject({
  version: z.literal(1),
  clientId: z.string().min(1),
  /** Only for a client type that has one. */
  clientSecret: z.string().min(1).optional(),
  refreshToken: z.string().min(1),
  /** The connected account's identity, from connect (#4208): no access token carries it (#5122 SQ9). */
  account: z.strictObject({ email: z.string().min(1), subject: z.string().min(1).optional() }),
  scopes: z.array(z.string().min(1)),
  connectedAt: z.iso.datetime({ offset: true }),
});
export type GoogleTokenRecord = z.infer<typeof googleTokenRecordSchema>;

/**
 * The one scope every v1 Gmail write tool accepts (#5518): `brain google
 * connect --write` asks for it, and the host and `brain google` refuse a
 * write (`write_scope_missing`) on a connection whose `scopes` lack it.
 */
export const GOOGLE_GMAIL_WRITE_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

/** Why a key secret cannot be used. */
export type GoogleTokenKeyProblem = "token_key_unset" | "token_key_short";

/** The key secret's problem, or null when it can seal and open. It is used verbatim. */
export function googleTokenKeyProblem(key: string | undefined): GoogleTokenKeyProblem | null {
  if (!key) return "token_key_unset";
  return [...key].length < GOOGLE_TOKEN_KEY_MIN_LENGTH ? "token_key_short" : null;
}

/** Why an envelope does not open. */
export type GoogleTokenOpenFailure = "token_malformed" | "token_unsupported" | "token_key_mismatch";
export type GoogleTokenOpened =
  | { ok: true; record: GoogleTokenRecord }
  | { ok: false; reason: GoogleTokenOpenFailure };

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const base64 = (bytes: number | "any") =>
  z
    .string()
    .refine(
      (value) =>
        BASE64.test(value) &&
        (bytes === "any"
          ? Buffer.from(value, "base64").length > TAG_BYTES
          : Buffer.from(value, "base64").length === bytes),
    );

const envelope = z.strictObject({
  v: z.literal(1),
  kdf: z.strictObject({
    alg: z.literal(GOOGLE_TOKEN_KDF.alg),
    N: z.literal(GOOGLE_TOKEN_KDF.N),
    r: z.literal(GOOGLE_TOKEN_KDF.r),
    p: z.literal(GOOGLE_TOKEN_KDF.p),
    salt: base64(SALT_BYTES),
  }),
  alg: z.literal("A256GCM"),
  iv: base64(IV_BYTES),
  ct: base64("any"),
});
type Envelope = z.infer<typeof envelope>;

/** JSON with every object's keys sorted and no whitespace: the same bytes for the same value. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** The additional authenticated data: the envelope without `ct`. */
const additionalData = (sealed: Omit<Envelope, "ct">) =>
  Buffer.from(canonical({ v: sealed.v, kdf: sealed.kdf, alg: sealed.alg, iv: sealed.iv }), "utf8");

function deriveKey(key: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(
      Buffer.from(key, "utf8"),
      salt,
      KEY_BYTES,
      {
        N: GOOGLE_TOKEN_KDF.N,
        r: GOOGLE_TOKEN_KDF.r,
        p: GOOGLE_TOKEN_KDF.p,
        maxmem: SCRYPT_MAXMEM,
      },
      (error, derived) => (error ? reject(error) : resolve(derived)),
    ),
  );
}

/**
 * Encrypts a record into the envelope's JSON text, with a fresh salt and IV.
 * Throws on a record the schema refuses or a key secret that cannot be used:
 * the caller made it, and nothing is written.
 */
export async function sealGoogleToken(record: GoogleTokenRecord, key: string): Promise<string> {
  return sealGoogleEnvelope(googleTokenRecordSchema.parse(record), key);
}

/** Internal encrypted JSON envelope, also used by the single-use OAuth attempt. */
export async function sealGoogleEnvelope(value: unknown, key: string): Promise<string> {
  const problem = googleTokenKeyProblem(key);
  if (problem) throw new Error(`The Google token key cannot be used (${problem}).`);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const salt = randomBytes(SALT_BYTES),
    iv = randomBytes(IV_BYTES);
  const head = {
    v: 1 as const,
    kdf: { ...GOOGLE_TOKEN_KDF, salt: salt.toString("base64") },
    alg: "A256GCM" as const,
    iv: iv.toString("base64"),
  };
  const derived = await deriveKey(key, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", derived, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(additionalData(head));
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return JSON.stringify({ ...head, ct: ct.toString("base64") });
  } finally {
    derived.fill(0);
    plaintext.fill(0);
  }
}

/**
 * Opens the envelope's JSON text with the key secret. Never throws: a text
 * that is not an envelope is `token_malformed`, an envelope or record of
 * another version or with other parameters `token_unsupported`, and one that
 * fails authentication `token_key_mismatch`.
 */
export async function openGoogleToken(text: string, key: string): Promise<GoogleTokenOpened> {
  const opened = await openGoogleEnvelope(text, key);
  if (!opened.ok) return opened;
  const record = opened.value;
  if (record === null || typeof record !== "object" || Array.isArray(record))
    return { ok: false, reason: "token_malformed" };
  if ((record as { version?: unknown }).version !== 1)
    return { ok: false, reason: "token_unsupported" };
  const valid = googleTokenRecordSchema.safeParse(record);
  return valid.success
    ? { ok: true, record: valid.data }
    : { ok: false, reason: "token_malformed" };
}

/** Opens encrypted JSON; its caller validates its own record schema before use. */
export async function openGoogleEnvelope(
  text: string,
  key: string,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: GoogleTokenOpenFailure }> {
  try {
    if (googleTokenKeyProblem(key)) return { ok: false, reason: "token_key_mismatch" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: "token_malformed" };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return { ok: false, reason: "token_malformed" };
    const shape = parsed as Record<string, unknown>;
    if (shape.v !== 1)
      return { ok: false, reason: shape.v === undefined ? "token_malformed" : "token_unsupported" };
    const checked = envelope.safeParse(parsed);
    if (!checked.success) {
      // Another cipher or other key derivation parameters are another format, not damage.
      const kdf =
        shape.kdf !== null && typeof shape.kdf === "object"
          ? (shape.kdf as Record<string, unknown>)
          : {};
      const other =
        (shape.alg !== undefined && shape.alg !== "A256GCM") ||
        (Object.keys(GOOGLE_TOKEN_KDF) as (keyof typeof GOOGLE_TOKEN_KDF)[]).some(
          (name) => kdf[name] !== undefined && kdf[name] !== GOOGLE_TOKEN_KDF[name],
        );
      return { ok: false, reason: other ? "token_unsupported" : "token_malformed" };
    }
    const sealed = checked.data;
    const ct = Buffer.from(sealed.ct, "base64");
    const derived = await deriveKey(key, Buffer.from(sealed.kdf.salt, "base64"));
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", derived, Buffer.from(sealed.iv, "base64"), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(additionalData(sealed));
      decipher.setAuthTag(ct.subarray(ct.length - TAG_BYTES));
      plaintext = Buffer.concat([
        decipher.update(ct.subarray(0, ct.length - TAG_BYTES)),
        decipher.final(),
      ]);
    } catch {
      return { ok: false, reason: "token_key_mismatch" };
    } finally {
      derived.fill(0);
    }
    let record: unknown;
    try {
      record = JSON.parse(plaintext.toString("utf8"));
    } catch {
      return { ok: false, reason: "token_malformed" };
    } finally {
      plaintext.fill(0);
    }
    return { ok: true, value: record };
  } catch {
    return { ok: false, reason: "token_malformed" };
  }
}
