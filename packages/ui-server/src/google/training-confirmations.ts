/**
 * The owner's "does not train on my data" confirmations (#5127; ruling 7,
 * Nov 30 Q7). One row per brain, recipient and Google account, dated and
 * kept host-side. Only an accepted warning card writes one (`./training.ts`);
 * the owner's routes list and withdraw them, and a withdrawal applies to the
 * next call, which reads the table again. The write worker loads this module,
 * so it imports nothing of the Gmail tools.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  GOOGLE_TRAINING_CONFIRMATION_SCHEMA,
  GOOGLE_TRAINING_LIMITS,
  GOOGLE_TRAINING_RECIPIENT_SCHEMA,
  googleTrainingRecipientKey,
  type GoogleTrainingConfirmation,
  type GoogleTrainingRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";

const id = z.string().min(1).max(GOOGLE_TRAINING_LIMITS.idChars);
const account = z.string().min(1).max(GOOGLE_TRAINING_LIMITS.accountChars);
const confirmSchema = z.strictObject({
  id,
  brainId: z.string().min(1).max(4096),
  recipient: GOOGLE_TRAINING_RECIPIENT_SCHEMA,
  account,
  principalId: z.string().min(1).max(2048),
  at: z.number().int().nonnegative(),
});
export type GoogleTrainingConfirmInput = z.infer<typeof confirmSchema>;

interface Row {
  id: string;
  recipient_key: string;
  recipient_json: string;
  account: string;
  confirmed_at: number;
}

export const url = import.meta.url;
export function setup(db: Database) {
  return {
    /**
     * Records one confirmation. Only a warning the owner accepted calls it, and only when no readable row
     * answered for the same recipient and account, so one that is there is replaced: its date is the new one.
     */
    confirm(raw: GoogleTrainingConfirmInput): void {
      const c = confirmSchema.parse(raw);
      db.query(`INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(brain_id,recipient_key,account) DO UPDATE SET id=excluded.id,
          recipient_json=excluded.recipient_json,principal_id=excluded.principal_id,confirmed_at=excluded.confirmed_at`).run(
        c.id,
        c.brainId,
        googleTrainingRecipientKey(c.recipient),
        JSON.stringify(c.recipient),
        c.account,
        c.principalId,
        c.at,
      );
    },
    /** Deletes one confirmation of this brain; whether a row went. */
    withdraw(brainId: string, confirmationId: string): boolean {
      z.string().min(1).parse(brainId);
      id.parse(confirmationId);
      return (
        db
          .query("DELETE FROM google_training_confirmations WHERE brain_id=? AND id=?")
          .run(brainId, confirmationId).changes > 0
      );
    },
  };
}

/** A stored row as the listing returns it, or null when it no longer parses. */
function confirmation(row: Row): GoogleTrainingConfirmation | null {
  let recipient: unknown;
  try {
    recipient = JSON.parse(row.recipient_json);
  } catch {
    return null;
  }
  const parsed = GOOGLE_TRAINING_CONFIRMATION_SCHEMA.safeParse({
    id: row.id,
    recipient,
    account: row.account,
    confirmedAt: row.confirmed_at,
  });
  // A row whose key no longer matches its recipient answers nothing: it can never cover another recipient.
  return parsed.success && googleTrainingRecipientKey(parsed.data.recipient) === row.recipient_key
    ? parsed.data
    : null;
}

export function createGoogleTrainingConfirmations(
  db: Database,
  writer?: SqliteWriter,
  report?: (message: string) => void,
) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const tell = (message: string) => {
    try {
      report?.(message);
    } catch {
      /* A failing report changes nothing. */
    }
  };
  return {
    confirm: (c: GoogleTrainingConfirmInput) => call("confirm", c),
    withdraw: (brainId: string, confirmationId: string) =>
      call("withdraw", brainId, confirmationId),
    /**
     * The confirmation for exactly this recipient and account, or null. Read on every call, so a withdrawal
     * applies to the next one. Throws when the table cannot be read; the caller then sends nothing.
     */
    find(
      brainId: string,
      recipient: GoogleTrainingRecipient,
      accountAddress: string,
    ): GoogleTrainingConfirmation | null {
      const row = db
        .query<
          Row,
          [string, string, string]
        >(`SELECT id, recipient_key, recipient_json, account, confirmed_at
        FROM google_training_confirmations WHERE brain_id=? AND recipient_key=? AND account=?`)
        .get(
          brainId,
          googleTrainingRecipientKey(GOOGLE_TRAINING_RECIPIENT_SCHEMA.parse(recipient)),
          account.parse(accountAddress),
        );
      return row ? confirmation(row) : null;
    },
    /** Every readable confirmation of this brain, oldest first; an unreadable row is skipped and reported. */
    list(brainId: string): GoogleTrainingConfirmation[] {
      const rows = db
        .query<Row, [string]>(`SELECT id, recipient_key, recipient_json, account, confirmed_at
        FROM google_training_confirmations WHERE brain_id=? ORDER BY confirmed_at, id`)
        .all(brainId);
      const out: GoogleTrainingConfirmation[] = [];
      for (const row of rows) {
        const parsed = confirmation(row);
        if (parsed) out.push(parsed);
      }
      if (out.length < rows.length)
        tell(
          `${rows.length - out.length} unreadable Google training confirmation record(s) skipped.`,
        );
      return out;
    },
  };
}
export type GoogleTrainingConfirmations = ReturnType<typeof createGoogleTrainingConfirmations>;
