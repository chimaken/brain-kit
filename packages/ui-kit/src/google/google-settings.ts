/**
 * The shapes and words the Google settings section shares (#4218; plan §9
 * "Settings"). Presentational only: every type here is what a container maps
 * a host read onto, and nothing here reads, writes or formats a time.
 *
 * The shapes are local to the kit on purpose. The section is drawn from
 * `GoogleAvailabilityStatus` (`packages/ui-server/src/google/credential.ts`),
 * the resolved `google` policy block (`resolveGooglePolicy`,
 * `packages/common/src/google/policy.ts`), the training confirmations of
 * #5127 and the disconnect action of #5124, but the kit depends on none of
 * those packages: ui-react maps each read onto these props, as it does for
 * every Gmail component.
 */
import type { GoogleHostTime } from "./shared.js";

/* ── Policy ─────────────────────────────────────────────────────────────── */

/** An effect class, as the policy names it. */
export type GoogleEffectClassView = "read" | "reversible" | "irreversible";

/** What a policy may say about a class or an operation. */
export type GooglePolicyModeView = "deny" | "ask" | "allow";

/**
 * The modes each class may take, least first. A read never asks (it has no
 * card), and an irreversible call never runs without one. This restates the
 * policy schema's rule (`GOOGLE_CLASS_MODES`,
 * `packages/common/src/google/policy.ts`) so that a control never offers a
 * mode the schema refuses; the host still validates every proposal.
 */
export const GOOGLE_SETTINGS_CLASS_MODES: Readonly<
  Record<GoogleEffectClassView, readonly GooglePolicyModeView[]>
> = Object.freeze({
  read: Object.freeze(["deny", "allow"] as const),
  reversible: Object.freeze(["deny", "ask", "allow"] as const),
  irreversible: Object.freeze(["deny", "ask"] as const),
});

/** The policy's three class modes, as the resolved block holds them. */
export interface GooglePolicyModesView {
  read: "deny" | "allow";
  reversible: "deny" | "ask" | "allow";
  irreversible: "deny" | "ask";
}

/** One catalog operation: its id, its base class and its override, `null` when the policy sets none. */
export interface GoogleOperationOverrideView {
  id: string;
  base: GoogleEffectClassView;
  override: GooglePolicyModeView | null;
}

/** The part of the resolved `google` block the controls edit. */
export interface GooglePolicyView {
  modes: GooglePolicyModesView;
  /** Every catalog operation, in catalog order. */
  operations: readonly GoogleOperationOverrideView[];
  /** `gmail.send_to`, in the policy's order and spelling. */
  sendTo: readonly string[];
  /** `gmail.hidden_labels`, in the policy's order and spelling. */
  hiddenLabels: readonly string[];
}

/**
 * One proposed policy edit: the complete new value of the one key it
 * changes, never a delta. `modes` is the whole `google.modes` object,
 * `operations` the whole `google.operations` map (an operation with no
 * override is absent), and `send_to` and `hidden_labels` the whole
 * `google.gmail` list. The container hands it to the policy proposals, and
 * nothing changes until the owner approves the review.
 */
export type GooglePolicyEdit =
  | { modes: GooglePolicyModesView }
  | { operations: Record<string, GooglePolicyModeView> }
  | { send_to: string[] }
  | { hidden_labels: string[] };

/** The key an edit changes. */
export type GooglePolicyField = "modes" | "operations" | "send_to" | "hidden_labels";

export const MODE_WORDS: Record<GooglePolicyModeView, string> = {
  deny: "Deny",
  ask: "Ask",
  allow: "Allow",
};

/** Each class, as Settings names it, and what falls in it. */
export const CLASS_WORDS: Record<GoogleEffectClassView, { title: string; text: string }> = {
  read: {
    title: "Reading mail",
    text: "Searching, reading and listing labels. A read has no card to ask with, so it is allowed or denied.",
  },
  reversible: {
    title: "Changes Brain can reverse",
    text: "Archiving, marking, starring, labelling and saving drafts. They change only your mailbox.",
  },
  irreversible: {
    title: "Changes that can't be undone",
    text: "Sending and trashing. Each one asks on its card, or is denied.",
  },
};

/** An operation's words: the read card's short name for a read, the journal's for a write. */
const OPERATION_WORDS: Record<string, string> = {
  "gmail.search": "Mail search",
  "gmail.thread.get": "Read thread",
  "gmail.message.get": "Read email",
  "gmail.draft.get": "Read draft",
  "gmail.labels.list": "List labels",
  "gmail.modify": "Label change",
  "gmail.trash": "Trash",
  "gmail.draft.save": "Draft save",
  "gmail.draft.send": "Send",
};

/** An operation as a reader names it; an id the kit has no words for is shown as itself. */
export const operationWords = (id: string): string => OPERATION_WORDS[id] ?? id;

/* ── Account and endpoints ──────────────────────────────────────────────── */

/** One OAuth scope the connection holds or the policy needs. */
export interface GoogleScopeView {
  /** The scope as Google names it. */
  scope: string;
  granted: boolean;
  /** The policy needs it: reads need the read scope, a policy that lets Brain change mail needs the write scope. */
  needed: boolean;
}

/** The restriction a definite revocation left (#5124): its cause, when it was kept, and whether it outlives a restart. */
export interface GoogleRevocationView {
  cause: "refresh_refused" | "record_unreadable";
  at: GoogleHostTime | null;
  kept: boolean;
}

/** The connected account, as the host's availability check reports it. */
export interface GoogleAccountView {
  state: "available" | "unavailable";
  /** Why it is unavailable, as the host's reason code; null when available. */
  reason: string | null;
  /** What to do about it, in the host's words, naming the setting. Null when available. */
  detail: string | null;
  /** The connected address, or null when no token names one. */
  email: string | null;
  connectedAt: GoogleHostTime | null;
  /** Every scope granted or needed, in the host's order; null when the token could not be opened. */
  scopes: readonly GoogleScopeView[] | null;
  /** Whether the grant holds Gmail's write scope (`brain google connect --write`); null when unknown. */
  write: boolean | null;
  /** Whether the policy lets Brain change mail at all, so a grant without the write scope matters. */
  policyWrites: boolean;
  revocation: GoogleRevocationView | null;
}

/**
 * One Workspace MCP endpoint the host calls, and what its last check found:
 * it answered, it gave no usable answer, or it (or the host's credential)
 * refused the request.
 */
export interface GoogleEndpointView {
  /** `gmail`, later `calendar`. */
  service: string;
  /** The endpoint's address. */
  url: string;
  state: "answering" | "not_answering" | "refused" | "unchecked";
  checkedAt?: GoogleHostTime | null;
}

const SCOPE_WORDS: Record<string, string> = {
  "https://www.googleapis.com/auth/gmail.readonly": "Read your mail",
  "https://www.googleapis.com/auth/gmail.modify": "Change your mail",
  openid: "Sign in with Google",
  email: "See your email address",
  "https://www.googleapis.com/auth/userinfo.email": "See your email address",
};

/** A scope's words, or null when the kit has none and shows the scope itself. */
export const scopeWords = (scope: string): string | null => SCOPE_WORDS[scope] ?? null;

const SERVICE_WORDS: Record<string, string> = { gmail: "Gmail", calendar: "Calendar" };
export const serviceWords = (service: string): string => SERVICE_WORDS[service] ?? service;

/* ── Training confirmations (#5127) ─────────────────────────────────────── */

/**
 * Who a confirmation covers: a model provider, as a turn's backend names it,
 * or a voice provider. `vendor` is for display only.
 */
export type GoogleTrainingRecipientView =
  | {
      kind: "model";
      backend: string;
      origin: string;
      billing: "subscription" | "api" | "unknown";
      vendor: string | null;
    }
  | { kind: "voice"; provider: string };

/** One confirmation that a recipient does not train on the owner's data, for one Google account. */
export interface GoogleTrainingConfirmation {
  id: string;
  recipient: GoogleTrainingRecipientView;
  account: string;
  confirmedAt: GoogleHostTime;
}

const VENDORS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  groq: "Groq",
  cerebras: "Cerebras",
  fireworks: "Fireworks",
  together: "Together AI",
  moonshotai: "Moonshot AI",
  minimax: "MiniMax",
  zai: "Z.ai",
};
const BACKENDS: Record<string, string> = { claude: "Claude", pi: "Pi" };
const BILLING: Record<string, string | null> = {
  subscription: "subscription",
  api: "API key",
  unknown: null,
};
const VOICE: Record<string, string> = { "gemini-live": "Gemini Live", "gpt-live": "GPT-Live" };

/** A voice provider's name. */
export const voiceProviderName = (provider: string): string => VOICE[provider] ?? provider;

function hostOf(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/** The recipient as the training warning names it: the provider Brain knows runs that address, or the address's host. */
export function trainingRecipientWords(recipient: GoogleTrainingRecipientView): string {
  if (recipient.kind === "voice") return voiceProviderName(recipient.provider);
  return recipient.vendor
    ? (VENDORS[recipient.vendor] ?? recipient.vendor)
    : hostOf(recipient.origin);
}

/** How it receives the mail: "Claude · subscription", or "Voice". */
export function trainingRouteWords(recipient: GoogleTrainingRecipientView): string {
  if (recipient.kind === "voice") return "Voice";
  return [BACKENDS[recipient.backend] ?? recipient.backend, BILLING[recipient.billing] ?? null]
    .filter(Boolean)
    .join(" · ");
}

/* ── Disconnect (#5124) ─────────────────────────────────────────────────── */

/** One chat marked as holding Google data. */
export interface GoogleMarkedChatView {
  sessionId: string;
  title: string;
  markedAt: GoogleHostTime;
}

/** What disconnect would do, as its preview lists it. */
export interface GoogleDisconnectPreview {
  /** The account it disconnects, or null when no token names one. */
  account: string | null;
  /** A definite revocation already restricts the account: nothing is sent to Google. */
  revoked: boolean;
  /** Every marked chat, oldest mark first. */
  chats: readonly GoogleMarkedChatView[];
  /** What confirm empties, in order. */
  purges: readonly string[];
  /** What disconnect cannot reach. */
  unreachable: readonly string[];
}

/** The owner's choice, exactly as confirm takes it: every chat the preview listed, and those of them kept. */
export interface GoogleDisconnectChoice {
  reviewed: string[];
  keep: string[];
}

/** What confirm answered. */
export interface GoogleDisconnectAnswer {
  status: "complete" | "revocation_failed" | "partial";
  revocation: {
    state: "revoked" | "already_invalid" | "already_revoked" | "no_token" | "failed";
    reason: string | null;
    manualStep: string | null;
  };
  token: "removed" | "absent" | "failed";
  home: { removed: readonly string[]; failed: readonly { name: string; code: string }[] };
  stores: readonly { store: string; outcome: "purged" | "failed" }[];
  chats: {
    deleted: readonly string[];
    kept: readonly { sessionId: string; holdsGoogleData: true }[];
    failed: readonly { sessionId: string; reason: string }[];
  };
}

/** The purge of the account's Google home: the token and its other files, which the answer reports as `token` and `home`, never as a store. */
export const HOME_PURGE = "google_home";

/**
 * The token's file in the account's Google home, as the answer's `home`
 * names it: `GOOGLE_TOKEN_FILE` (`packages/common/src/google/token/envelope.ts`),
 * which the kit does not import. A token that could not be removed is
 * reported as `token: "failed"` and also by this name in `home.failed`.
 */
export const TOKEN_FILE = "token.enc";

const PURGE_WORDS: Record<string, string> = {
  [HOME_PURGE]: "The token and the account's other Google files on this host",
  google_read_grants: "Chats' read grants",
  google_read_answers: "Google's read requests and how they were answered",
  google_read_items: "Mail details kept to name read requests",
  google_read_item_gaps: "Notes of where those details are incomplete",
  google_call_events: "The record of each Google call",
};

/** A store's words; one the kit has no words for is shown as itself. */
export const purgeWords = (store: string): string => PURGE_WORDS[store] ?? store;

const UNREACHABLE_WORDS: Record<string, string> = {
  provider_copies: "Copies your model and voice providers hold",
  backups: "Backups of this host",
  exports: "Exports you made",
  note_history: "Notes in your brain's git history",
};

export const unreachableWords = (place: string): string => UNREACHABLE_WORDS[place] ?? place;
