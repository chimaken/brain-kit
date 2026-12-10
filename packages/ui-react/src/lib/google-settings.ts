/**
 * Settings › Google (#4218): the owner-only internal routes, and their
 * answers mapped onto the kit's `GoogleSettingsSection`,
 * `GooglePolicyControls`, `GoogleTrainingConfirmations` and
 * `GoogleDisconnectFlow` props, with the times the kit asks its host to
 * format. The routes are documented in `docs/http-api.md` ("Google settings",
 * "Google training confirmations" and "Google disconnect").
 *
 * The list fields' checks are the policy schema's own rules
 * (`parseGoogleAllowListEntry`, `isGmailLabelId`, `GOOGLE_POLICY_BOUNDS`,
 * through `@schlessera/brain-ui-sdk/tool-contracts`), so a control refuses in
 * place what the host would refuse.
 */
import type {
  GoogleAccountView,
  GoogleDisconnectAnswer,
  GoogleDisconnectChoice,
  GoogleDisconnectPreview,
  GoogleEndpointView,
  GooglePolicyEdit,
  GooglePolicyField,
  GooglePolicyView,
  GoogleTrainingConfirmation as KitTrainingConfirmation,
} from "@schlessera/brain-ui-kit";
import type {
  GoogleDisconnectPreviewRead,
  GoogleDisconnectResultRead,
  GoogleEndpointRead,
  GooglePolicyProposalRead,
  GoogleSettingsAccountRead,
  GoogleSettingsPolicyRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  GOOGLE_POLICY_BOUNDS,
  isGmailLabelId,
  parseGoogleAllowListEntry,
  POLICY_CHANGE_REVIEW_SCHEMA,
  type GoogleTrainingConfirmation,
  type PolicyChangeReview,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { BrainUiServices } from "../root.js";
import { ApiRequestError } from "./api-client.js";
import { sinceTime, untilTime } from "./google-standing.js";

/** A successful answer that is not the route's envelope; never the route's absence, which is a 404. */
class GoogleSettingsAnswerError extends Error {
  constructor(message = "The server's answer was not understood.") {
    super(message);
    this.name = "GoogleSettingsAnswerError";
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** A refusal's machine reason: the route's `code`, or the disconnect's `reason`; null when it names none. */
export function googleRefusal(error: unknown): string | null {
  if (!(error instanceof ApiRequestError)) return null;
  const body = record(error.body);
  const code = body?.code ?? body?.reason;
  return typeof code === "string" ? code : null;
}

/**
 * The routes, through the root's account-lifetime guarded request, as
 * `googleStandingApi` reaches its own. A failure is an `ApiRequestError` with
 * the route's own words (`message`, else `error`), its status and its body; a
 * malformed success is a `GoogleSettingsAnswerError`.
 */
export function googleSettingsApi(root: Pick<BrainUiServices, "request" | "apiBase">) {
  async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await root.request(`${root.apiBase()}${path}`, {
      cache: "no-store",
      credentials: "include",
      ...(body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    });
    const parsed: unknown = await response.json().catch(() => undefined);
    const read = record(parsed);
    if (!response.ok) {
      const words =
        typeof read?.message === "string"
          ? read.message
          : typeof read?.error === "string"
            ? read.error
            : `HTTP ${response.status}`;
      throw new ApiRequestError(words, response.status, [], parsed);
    }
    if (!read) throw new GoogleSettingsAnswerError();
    return read;
  }
  const list = <T>(value: unknown): T[] => {
    if (!Array.isArray(value)) throw new GoogleSettingsAnswerError();
    return value as T[];
  };
  const training = "/google/training-confirmations";
  return {
    /** What the section draws. Never a request to Google. */
    status: async () => {
      const read = await call("/google/status");
      if (!record(read.account) || !record(read.policy) || !Array.isArray(read.endpoints))
        throw new GoogleSettingsAnswerError();
      return read as unknown as GoogleSettingsRead;
    },
    /** Lists each endpoint's catalog once; joins a check already running. */
    checkEndpoints: async () =>
      list<GoogleEndpointRead>((await call("/google/endpoints/check", {})).endpoints),
    /** One control's complete new value, proposed for review against the policy version shown. */
    propose: async (edit: GooglePolicyEdit, baseHash: string | null) => {
      const read = await call("/google/policy", { edit, baseHash });
      if (typeof read.turn_id !== "string" || typeof read.request_id !== "string")
        throw new GoogleSettingsAnswerError();
      return {
        turn_id: read.turn_id,
        request_id: read.request_id,
        review: POLICY_CHANGE_REVIEW_SCHEMA.parse(read.review),
      } satisfies GooglePolicyProposalRead;
    },
    /** The proposing owner's one answer to that exact review. A repeat only reads the recorded outcome. */
    decide: async (
      turnId: string,
      requestId: string,
      approve: boolean,
    ): Promise<PolicyChangeReview> =>
      POLICY_CHANGE_REVIEW_SCHEMA.parse(
        await call(
          `/google/policy/${encodeURIComponent(turnId)}/${encodeURIComponent(requestId)}`,
          { approve },
        ),
      ),
    confirmations: async () =>
      list<GoogleTrainingConfirmation>((await call(training)).confirmations),
    withdraw: async (id: string) => {
      const withdrawn = (await call(`${training}/withdraw`, { id })).withdrawn;
      if (typeof withdrawn !== "boolean") throw new GoogleSettingsAnswerError();
      return withdrawn;
    },
    /** Settings' one way to give a voice provider's confirmation, for the policy's account (#5127 Q1). */
    giveVoice: async (provider: string, account: string) => {
      const read = await call(`${training}/confirm`, {
        recipient: { kind: "voice", provider },
        account,
      });
      if (!record(read.confirmation)) throw new GoogleSettingsAnswerError();
      return read.confirmation as GoogleTrainingConfirmation;
    },
    disconnectPreview: async () => {
      const read = await call("/google/disconnect");
      if (!record(read.credential) || !Array.isArray(read.chats))
        throw new GoogleSettingsAnswerError();
      return read as unknown as GoogleDisconnectPreviewRead;
    },
    /** Exactly the chats the preview listed, and those of them kept. */
    disconnect: async (choice: GoogleDisconnectChoice) => {
      const read = await call("/google/disconnect", {
        reviewed: [...choice.reviewed],
        keep: [...choice.keep],
      });
      if (typeof read.status !== "string" || !record(read.chats))
        throw new GoogleSettingsAnswerError();
      return read as unknown as GoogleDisconnectResultRead;
    },
  };
}

/* ── Mapping ────────────────────────────────────────────────────────────── */

const time = (iso: string | null, now: number) => {
  const ms = iso === null ? NaN : Date.parse(iso);
  return Number.isFinite(ms) ? sinceTime(ms, now) : null;
};

/** The account card, from the host's credential check. */
export function accountView(account: GoogleSettingsAccountRead, now: number): GoogleAccountView {
  return {
    state: account.state,
    reason: account.reason,
    detail: account.detail,
    email: account.email,
    connectedAt: time(account.connectedAt, now),
    scopes: account.scopes ? account.scopes.map((scope) => ({ ...scope })) : null,
    write: account.write,
    policyWrites: account.policyWrites,
    revocation: account.revocation
      ? {
          cause: account.revocation.cause,
          at: time(account.revocation.at, now),
          kept: account.revocation.kept,
        }
      : null,
  };
}

const ENDPOINT_STATE: Record<GoogleEndpointRead["state"], GoogleEndpointView["state"]> = {
  answered: "answering",
  not_answered: "not_answering",
  refused: "refused",
  unchecked: "unchecked",
};

/** Each endpoint and its last check; a check today reads as its time. */
export function endpointViews(
  endpoints: readonly GoogleEndpointRead[],
  now: number,
): GoogleEndpointView[] {
  return endpoints.map((endpoint) => {
    const at = endpoint.checkedAt === null ? NaN : Date.parse(endpoint.checkedAt);
    return {
      service: endpoint.service,
      url: endpoint.url,
      state: ENDPOINT_STATE[endpoint.state] ?? "unchecked",
      checkedAt: Number.isFinite(at) ? untilTime(at, now) : null,
    };
  });
}

/** The part of the policy the controls edit. */
export function policyView(policy: GoogleSettingsPolicyRead): GooglePolicyView {
  return {
    modes: { ...policy.modes },
    operations: policy.operations.map((operation) => ({ ...operation })),
    sendTo: [...policy.sendTo],
    hiddenLabels: [...policy.hiddenLabels],
  };
}

/** The key an edit changes. */
export const editField = (edit: GooglePolicyEdit): GooglePolicyField =>
  "modes" in edit
    ? "modes"
    : "operations" in edit
      ? "operations"
      : "send_to" in edit
        ? "send_to"
        : "hidden_labels";

/** Why `entry` cannot join `gmail.send_to`: the policy schema's own rule, and its bound. */
export function checkSendTo(entry: string, list: readonly string[]): string | null {
  if (list.length >= GOOGLE_POLICY_BOUNDS.sendTo)
    return `The list holds at most ${GOOGLE_POLICY_BOUNDS.sendTo} entries.`;
  return parseGoogleAllowListEntry(entry).ok
    ? null
    : "Use self, *@domain for exactly one domain, or one plain address with no display name.";
}

/** Why `id` cannot join `gmail.hidden_labels`: a Gmail label id, within the schema's length and bound. */
export function checkHiddenLabel(id: string, list: readonly string[]): string | null {
  if (list.length >= GOOGLE_POLICY_BOUNDS.hiddenLabels)
    return `The list holds at most ${GOOGLE_POLICY_BOUNDS.hiddenLabels} labels.`;
  return id.length <= 80 && isGmailLabelId(id)
    ? null
    : "Use a Gmail label id, such as INBOX or Label_123, never a label name.";
}

/** The confirmations, oldest first as the host lists them, with their dates formatted. */
export function confirmationViews(
  rows: readonly GoogleTrainingConfirmation[],
  now: number,
): KitTrainingConfirmation[] {
  return rows.map((row) => ({
    id: row.id,
    recipient: row.recipient.kind === "voice" ? { ...row.recipient } : { ...row.recipient },
    account: row.account,
    confirmedAt: sinceTime(row.confirmedAt, now),
  }));
}

/** What disconnect would do, as the flow reviews it. */
export function previewView(
  read: GoogleDisconnectPreviewRead,
  now: number,
): GoogleDisconnectPreview {
  return {
    account: read.credential.account,
    revoked: read.credential.revocation !== null,
    chats: read.chats.map((chat) => ({
      sessionId: chat.sessionId,
      title: chat.title?.trim() || "Untitled chat",
      markedAt: time(chat.markedAt, now) ?? { short: "", full: "" },
    })),
    purges: [...read.purges],
    unreachable: [...read.unreachable],
  };
}

/** What confirm answered, as the flow draws it. */
export function answerView(read: GoogleDisconnectResultRead): GoogleDisconnectAnswer {
  return {
    status: read.status,
    revocation: { ...read.revocation },
    token: read.token,
    home: { removed: [...read.home.removed], failed: read.home.failed.map((f) => ({ ...f })) },
    stores: read.stores.map((store) => ({ ...store })),
    chats: {
      deleted: [...read.chats.deleted],
      kept: read.chats.kept.map((chat) => ({ ...chat })),
      failed: read.chats.failed.map((chat) => ({ ...chat })),
    },
  };
}
