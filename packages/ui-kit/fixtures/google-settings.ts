/**
 * Settings › Google (#4218) in the Odysseus world, the week before the pinned
 * 2026-07-12: the account and its grant, Google's MCP endpoints, the policy
 * the controls edit, the training confirmations (#5127) and the disconnect
 * preview and answers (#5124). Every string is invented for the stories; the
 * shapes follow the host's reads, and times arrive formatted, as the kit
 * takes them.
 */
import type {
  GoogleAccountView,
  GoogleDisconnectAnswer,
  GoogleDisconnectPreview,
  GoogleEndpointView,
  GooglePolicyView,
  GoogleScopeView,
  GoogleTrainingConfirmation,
} from "../src/google/google-settings.js";
import type { GoogleHostTime } from "../src/google/shared.js";

export const ODYSSEUS = "odysseus@example.com";

const at = (short: string, full: string): GoogleHostTime => ({ short, full });
export const SUN_12 = at("Sun 12 Jul", "Sunday 12 July 2026 at 08:40");
export const SAT_11 = at("Sat 11 Jul", "Saturday 11 July 2026 at 09:14");
export const FRI_10 = at("Fri 10 Jul", "Friday 10 July 2026 at 17:40");
export const THU_9 = at("Thu 9 Jul", "Thursday 9 July 2026 at 08:05");
export const WED_8 = at("Wed 8 Jul", "Wednesday 8 July 2026 at 19:22");
export const MON_6 = at("Mon 6 Jul", "Monday 6 July 2026 at 07:30");
export const CHECKED_1802 = at("18:02", "Sunday 12 July 2026 at 18:02");

export const READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const WRITE_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

/** Read, write and identity, all granted and all needed. */
export const fullScopes = (): GoogleScopeView[] => [
  { scope: READ_SCOPE, granted: true, needed: true },
  { scope: WRITE_SCOPE, granted: true, needed: true },
  { scope: "openid", granted: true, needed: true },
  { scope: "email", granted: true, needed: true },
];

/** Connected for reading only, under a policy that lets Brain change mail. */
export const readOnlyScopes = (): GoogleScopeView[] => [
  { scope: READ_SCOPE, granted: true, needed: true },
  { scope: WRITE_SCOPE, granted: false, needed: true },
  { scope: "openid", granted: true, needed: true },
  { scope: "email", granted: true, needed: true },
];

/** The connected account, able to change mail, under a policy that allows it. */
export const connected = (): GoogleAccountView => ({
  state: "available",
  reason: null,
  detail: null,
  email: ODYSSEUS,
  connectedAt: MON_6,
  scopes: fullScopes(),
  write: true,
  policyWrites: true,
  revocation: null,
});

/** Read-only grant; the policy allows changes, so each one is refused. */
export const readOnly = (): GoogleAccountView => ({ ...connected(), scopes: readOnlyScopes(), write: false });

/** A write grant under a policy that allows no changes: the write scope is broader than the policy uses. */
export const broader = (): GoogleAccountView => ({
  ...connected(),
  scopes: [{ scope: READ_SCOPE, granted: true, needed: true }, { scope: WRITE_SCOPE, granted: true, needed: false }, { scope: "openid", granted: true, needed: true }, { scope: "email", granted: true, needed: true }],
  policyWrites: false,
});

/** Google refused the grant's refresh as revoked: restricted, kept beside the token file. */
export const restricted = (): GoogleAccountView => ({
  ...connected(),
  state: "unavailable",
  reason: "revoked",
  detail: "Google revoked this connection. Confirm the purge in Settings, or reconnect with brain google connect.",
  revocation: { cause: "refresh_refused", at: SAT_11, kept: true },
});

/** A kept revocation record that no longer reads, and one only in memory. */
export const restrictedUnreadable = (): GoogleAccountView => ({ ...restricted(), revocation: { cause: "record_unreadable", at: null, kept: false } });

/** Unavailable for a reason the host names: the key does not open the token file. */
export const unavailable = (): GoogleAccountView => ({
  ...connected(),
  state: "unavailable",
  reason: "token_key_mismatch",
  detail: "The token file doesn't open with BRAIN_UI_GOOGLE_TOKEN_KEY. Set the key it was sealed with, or connect again.",
  scopes: null,
  write: null,
});

/** No token in the home. */
export const notConnected = (): GoogleAccountView => ({
  state: "unavailable",
  reason: "token_missing",
  detail: "No Google account is connected. Run brain google connect on the host.",
  email: null,
  connectedAt: null,
  scopes: null,
  write: null,
  policyWrites: true,
  revocation: null,
});

export const GMAIL_ENDPOINT = "https://gmailmcp.googleapis.com/mcp/v1";

export const answering = (): GoogleEndpointView[] => [{ service: "gmail", url: GMAIL_ENDPOINT, state: "answering", checkedAt: CHECKED_1802 }];
export const notAnswering = (): GoogleEndpointView[] => [{ service: "gmail", url: GMAIL_ENDPOINT, state: "not_answering", checkedAt: CHECKED_1802 }];
export const unchecked = (): GoogleEndpointView[] => [{ service: "gmail", url: GMAIL_ENDPOINT, state: "unchecked", checkedAt: null }];
/** The endpoint, or the host's credential, refused the check's request. */
export const refusedEndpoint = (): GoogleEndpointView[] => [{ service: "gmail", url: GMAIL_ENDPOINT, state: "refused", checkedAt: CHECKED_1802 }];

/** The catalog in order, with no override. */
const catalog = (): GooglePolicyView["operations"] => [
  { id: "gmail.search", base: "read", override: null },
  { id: "gmail.thread.get", base: "read", override: null },
  { id: "gmail.message.get", base: "read", override: null },
  { id: "gmail.draft.get", base: "read", override: null },
  { id: "gmail.labels.list", base: "read", override: null },
  { id: "gmail.modify", base: "reversible", override: null },
  { id: "gmail.trash", base: "irreversible", override: null },
  { id: "gmail.draft.save", base: "reversible", override: null },
  { id: "gmail.draft.send", base: "irreversible", override: null },
];

/** Odysseus's policy: reads allowed, changes ask, label changes allowed outright, trash denied; sends to Ithaca's household and himself; the suitors' label hidden. */
export const policy = (): GooglePolicyView => ({
  modes: { read: "allow", reversible: "ask", irreversible: "ask" },
  operations: catalog().map((operation) =>
    operation.id === "gmail.modify" ? { ...operation, override: "allow" } : operation.id === "gmail.trash" ? { ...operation, override: "deny" } : operation,
  ),
  sendTo: ["self", "*@ithaca.example", "penelope@example.com"],
  hiddenLabels: ["Label_7", "Label_31"],
});

/** The defaults: reads allowed, changes ask, nobody to send to, nothing hidden. */
export const defaultPolicy = (): GooglePolicyView => ({
  modes: { read: "allow", reversible: "ask", irreversible: "ask" },
  operations: catalog(),
  sendTo: [],
  hiddenLabels: [],
});

/** Long entries with no break opportunity: they wrap inside their rows. */
export const longEntries = (): GooglePolicyView => ({
  ...policy(),
  sendTo: ["self", "*@harbour-of-phorcys.ithaca.example", "telemachus.son-of-odysseus.prince-of-ithaca.and-heir-to-the-house@palace.ithaca.example"],
});

/**
 * The stories' stand-in for the policy schema's parsers. ui-react wires the
 * real ones (`parseGoogleAllowListEntry`, `isGmailLabelId`); these only have
 * to refuse what a story types.
 */
export function checkSendTo(entry: string): string | null {
  if (entry === "self") return null;
  if (/^\*@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(entry)) return null;
  if (/^[^\s@<>()*]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(entry)) return null;
  return "Use self, *@domain for exactly one domain, or one plain address.";
}

export function checkHiddenLabel(id: string): string | null {
  return /^(Label_[0-9]+|[A-Z][A-Z0-9_]*)$/.test(id) ? null : "Use a Gmail label id (INBOX, Label_123, …), never a label name.";
}

/* ── Training confirmations ─────────────────────────────────────────────── */

export const claudeSubscription: GoogleTrainingConfirmation = {
  id: "conf-claude",
  recipient: { kind: "model", backend: "claude", vendor: "anthropic", origin: "https://api.anthropic.com", billing: "subscription" },
  account: ODYSSEUS,
  confirmedAt: WED_8,
};
export const piOpenAiKey: GoogleTrainingConfirmation = {
  id: "conf-pi-openai",
  recipient: { kind: "model", backend: "pi", vendor: "openai", origin: "https://api.openai.com", billing: "api" },
  account: ODYSSEUS,
  confirmedAt: THU_9,
};
/** A gateway Brain does not know: named by its host, with a long address and no billing it could classify. */
export const piGateway: GoogleTrainingConfirmation = {
  id: "conf-pi-gateway",
  recipient: { kind: "model", backend: "pi", vendor: null, origin: "https://inference-gateway.harbour-of-phorcys.ithaca.example:8443", billing: "unknown" },
  account: ODYSSEUS,
  confirmedAt: FRI_10,
};
export const geminiLive: GoogleTrainingConfirmation = {
  id: "conf-gemini-live",
  recipient: { kind: "voice", provider: "gemini-live" },
  account: ODYSSEUS,
  confirmedAt: SAT_11,
};

export const confirmations = (): GoogleTrainingConfirmation[] => [claudeSubscription, piOpenAiKey, piGateway];

export const VOICE_PROVIDERS = ["gemini-live", "gpt-live"] as const;

/* ── Disconnect ─────────────────────────────────────────────────────────── */

export const PURGES = ["google_home", "google_read_grants", "google_read_answers", "google_read_items", "google_read_item_gaps", "google_call_events"];
export const UNREACHABLE = ["provider_copies", "backups", "exports", "note_history"];

export const preview = (): GoogleDisconnectPreview => ({
  account: ODYSSEUS,
  revoked: false,
  chats: [
    { sessionId: "chat-suitors", title: "Sort the suitors' letters", markedAt: MON_6 },
    { sessionId: "chat-loom", title: "Reply to Penelope about the loom", markedAt: WED_8 },
    { sessionId: "chat-phaeacia", title: "Voyage receipts from Phaeacia", markedAt: FRI_10 },
  ],
  purges: PURGES,
  unreachable: UNREACHABLE,
});

/** After Google revoked access: nothing is sent to Google. */
export const revokedPreview = (): GoogleDisconnectPreview => ({ ...preview(), revoked: true });

export const noChatsPreview = (): GoogleDisconnectPreview => ({ ...preview(), chats: [] });

/** A title with no break opportunity: it wraps inside its row. */
export const LONG_TITLE = "Ithaca-household-accounts-for-the-twenty-years-away-reconciled-against-Eumaeus's-herd-tallies";
export const longTitlePreview = (): GoogleDisconnectPreview => ({
  ...preview(),
  chats: [...preview().chats, { sessionId: "chat-accounts", title: LONG_TITLE, markedAt: SUN_12 }],
});

/** The answer reports the token and the home's files apart, so its stores are the purges without the home: five. */
const outcomes = () => PURGES.filter((store) => store !== "google_home").map((store) => ({ store, outcome: "purged" as const }));

/** Everything done; the loom chat kept. */
export const complete = (): GoogleDisconnectAnswer => ({
  status: "complete",
  revocation: { state: "revoked", reason: null, manualStep: null },
  token: "removed",
  // As #5124's `GoogleCredential.disconnect` answers: every name removed from
  // the home, the token file first, so the token is in both `token` and here.
  home: { removed: ["token.enc", "connection-generation"], failed: [] },
  stores: outcomes(),
  chats: { deleted: ["chat-suitors", "chat-phaeacia"], kept: [{ sessionId: "chat-loom", holdsGoogleData: true }], failed: [] },
});

/** Every local step done; Google didn't answer the revocation. */
export const revocationFailed = (): GoogleDisconnectAnswer => ({
  ...complete(),
  status: "revocation_failed",
  revocation: { state: "failed", reason: "network", manualStep: "Remove brain-kit's access by hand at https://myaccount.google.com/connections." },
  chats: { deleted: ["chat-suitors", "chat-loom", "chat-phaeacia"], kept: [], failed: [] },
});

/** A store and a chat did not finish. */
export const partial = (): GoogleDisconnectAnswer => ({
  ...complete(),
  status: "partial",
  stores: outcomes().map((store) => (store.store === "google_call_events" ? { ...store, outcome: "failed" as const } : store)),
  chats: { deleted: ["chat-suitors"], kept: [{ sessionId: "chat-loom", holdsGoogleData: true }], failed: [{ sessionId: "chat-phaeacia", reason: "busy" }] },
});

/**
 * The token file could not be removed, as #5124's `GoogleCredential.disconnect`
 * answers it: `token` says so, and `home.failed` names the same file, with
 * its error code, among the home's other files.
 */
export const tokenFailed = (): GoogleDisconnectAnswer => ({
  ...complete(),
  status: "partial",
  token: "failed",
  home: { removed: ["connection-generation"], failed: [{ name: "token.enc", code: "EBUSY" }] },
});
