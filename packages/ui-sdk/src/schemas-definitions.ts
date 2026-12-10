import {
  clientSafetyReadSchema,
  clientSafetySubscribeSchema,
  clientSafetyUnsubscribeSchema,
  serverSafetyHistorySchema,
  serverSafetyUpdateSchema,
  serverSafetyUnavailableSchema,
  safetyCapabilitiesSchema,
} from "./safety.js";
import { POLICY_CHANGE_REVIEW_SCHEMA } from "./tool-contracts/policy.js";
import {
  GOOGLE_MAIL_APPROVAL_SCHEMA,
  GOOGLE_PERMISSION_INPUT_SCHEMA,
  GOOGLE_READ_ANSWERED_SCHEMA,
} from "./tool-contracts/google.js";
import type {
  HygieneAction,
  HygieneDiff,
  HygieneEffect,
  HygieneMediaMatches,
  HygieneMediaPlan,
  HygieneMediaProbe,
  HygieneMediaReceipt,
  HygieneMediaRefusal,
  HygieneReviewCommand,
  HygieneReviewMediaUndoCommand,
  HygieneReviewRequest,
  HygienePreviewRequest,
  HygieneReviewState,
  HygieneReviewRead,
  HygieneWorktreeDetailsRead,
} from "./protocol.js";
import { attachmentFileSchema, sharedFileMetaSchema } from "./track-schemas.js";
// ============================================================
// Runtime wire-protocol schemas
//
// Both endpoints previously CAST parsed JSON to the protocol interfaces; these
// zod schemas make the boundary real: servers validate every inbound client
// frame. Each schema is assignability-bound to its protocol.ts interface via
// `satisfies z.ZodType<...>`; the compile-time equality test additionally
// checks exact keys, optionality, and nested values in both directions.
//
// Validation policy (matches the additive-only protocol contract):
// - Durable inbox commands and model-submitted effects use strict schemas.
//   Server frames remain loose; see the authority boundary below.
// - Other unknown OBJECT KEYS are PRESERVED (z.looseObject) — a newer peer may add
//   optional fields and they must survive the boundary.
// - Unknown FRAME TYPES fail the union — receivers should treat that as
//   "ignore frame" (client) or "protocol error" (server), never as a crash.
// - Size limits are enforced here, at the boundary, not deep in handlers.
// ============================================================

import { z } from "zod";
import { isMcpTimingServerName } from "./protocol-helpers.js";
import {
  CONVERSATION_LIMITS,
  HOST_STOP_CAUSES,
  LIVE_PERSONA_LIMITS,
  isOutputSpeed,
  isThinkingLevel,
  PILL_LABEL_MAX_CHARS,
  SESSION_NOT_FOUND,
  SHARE_MAX_FILES,
} from "./protocol.js";
import type { OutputSpeed, ThinkingLevel, StateRoomObservation } from "./protocol.js";

const thinkingLevelSchema = z.custom<ThinkingLevel>(isThinkingLevel, "Invalid thinking level");
const outputSpeedSchema = z.custom<OutputSpeed>(isOutputSpeed, "Invalid output speed");

import {
  ASK_USER_FORM_INPUT_SCHEMA,
  ASK_USER_FORM_ANSWER_SCHEMA,
  type AskUserFormNode,
  type AskUserFormAnswers,
} from "./tool-contracts/form.js";
import { BLOCK_SCHEMA } from "./tool-contracts/blocks.js";

import type {
  AskUserAnnotation,
  ClientConversationAudio,
  ClientConversationCommit,
  ClientConversationEndpoint,
  ClientConversationPlayback,
  ClientConversationStart,
  ConversationPersonaRef,
  ConversationProfile,
  LiveDefault,
  ServerLiveSettings,
  VoiceLiveSettings,
  ConversationVoice,
  LivePersona,
  LivePersonaListResponse,
  LivePersonaProviderStatus,
  LivePersonaStatus,
  LivePersonaSummary,
  ServerLivePersona,
  VoiceSettingsResponse,
  ClientConversationStop,
  ConversationAudioFormat,
  ConversationCapabilities,
  ConversationDisclosure,
  ConversationInterval,
  ConversationLimits,
  ConversationOutputRecord,
  ConversationWireEvent,
  ConversationWorkReceipt,
  ServerConversationClosed,
  ServerConversationEvent,
  ServerConversationOpened,
  ServerConversationOutput,
  ServerConversationPermission,
  ServerConversationWork,
  ServerToolResolution,
  ServerSessionQueue,
  QueuedFollowUpView,
  ClientHello,
  QueueAddRequest,
  QueueAddResult,
  ClientInboxResolve,
  ClientInboxSnooze,
  ClientInboxSubscribe,
  ClientInboxUnsubscribe,
  InboxView,
  InboxQueueStatus,
  InboxActionStatus,
  InboxDismissReason,
  InboxThread,
  InboxOperation,
  InboxWorkPayload,
  ResolutionEffect,
  V1ResolutionEffect,
  InboxOption,
  InboxItemBase,
  InboxQueueItem,
  InboxActionItem,
  InboxItem,
  InboxChange,
  InboxSnapshot,
  InboxDelta,
  ClientRetryTurn,
  ClientRetryStatus,
  ServerRetryReceipt,
  HandoffRequest,
  ClientHandoffPrepare,
  ClientHandoffPrepareCancel,
  ClientHandoffStatus,
  ServerHandoffDraft,
  ServerHandoffReceipt,
  MessagePart,
  SessionHistoryMessage,
  ServerAskUserListRequest,
  ServerAskUserRankRequest,
  ServerAskUserFormRequest,
  ServerAskUserRequest,
  ServerError,
  ServerHello,
  ServerLocationRequest,
  ServerMaskRequest,
  ServerMarkupRequest,
  ServerMessage,
  ServerChatRetired,
  DialogueEvidence,
  DialogueRecord,
  DialoguePage,
  ClientDialogueRead,
  ServerDialogueHistory,
  ServerResultMessage,
  MessageBlock,
  MessageSource,
  ServerMessageBlocks,
  ServerMessageLinks,
  ServerSessionHistory,
  ServerSessionInfo,
  ServerStatus,
  ServerTextDelta,
  ServerThinkingDelta,
  ServerToolApprovalRequest,
  UnreadableGoogleApproval,
  ServerGoogleReadAnswered,
  ApprovalDisplay,
  ServerToolInputDelta,
  ServerToolResult,
  ServerToolUseComplete,
  ServerToolUseStart,
  ClientAskUserCancel,
  ClientAskAnswerStatus,
  ClientPing,
  ServerAskAnswerReceipt,
  ServerPong,
  ClientAskUserListResponse,
  ClientAskUserRankResponse,
  ClientAskUserFormResponse,
  ClientAskUserResponse,
  ClientCancelRequest,
  ClientChatMessage,
  ClientEnvironment,
  ClientLocationError,
  ClientLocationResponse,
  ClientMaskError,
  ClientMaskResponse,
  ClientMarkupError,
  ClientMessage,
  ClientSessionResume,
  ApprovalChannel,
  ClientToolApproval,
  ClientToolDenial,
  NetworkApprovalOffer,
  NetworkApprovalScope,
  NetworkGrantView,
  ServerNetworkGrants,
  SessionNetworkGrantsResponse,
  ToolResolutionExpiryCause,
  ClientActivitySubscribe,
  ClientActivityUnsubscribe,
  ClientLocalExchange,
  LocalAnswer,
  LocalExchange,
  ServerLocalExchangeResult,
  ActivitySpan,
  ActivitySpanEvent,
  ServerActivitySnapshot,
  ServerActivityDelta,
  ModelUsage,
  TurnFailure,
  TurnRetry,
  TurnUsage,
  Draft,
  DraftAttachment,
  DraftListResponse,
  DraftRef,
  DraftSaveResponse,
  SessionRecovery,
  SessionRecoveryResult,
  DraftSummary,
  SessionDraftLimits,
} from "./protocol.js";
import {
  HANDOFF_MAX_CHARS,
  HANDOFF_MAX_REFERENCES,
  ALLOWED_IMAGE_MEDIA_TYPES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  LOCAL_ANSWER_CLOSE,
  MAX_LOCAL_ANSWER_CHARS,
  MAX_LOCAL_CONTEXT_CHARS,
  MAX_LOCAL_EXCHANGES_PER_MESSAGE,
  DRAFT_PREVIEW_CHARS,
  SESSION_DRAFT_LIMITS,
} from "./protocol.js";

// --- Boundary limits ---

/** Cap on one client→server WS frame (must fit a max-attachment chat message). */
export const MAX_CLIENT_FRAME_BYTES = 12_000_000;
/** Receipt routing has a small bounded discriminator probe and an independent meter. */
export const MAX_CLIENT_TURN_RECEIPT_BYTES = 4096;
/** Cap on a chat message's text (characters). */
export const MAX_PROMPT_CHARS = 200_000;
/** Cap on any short id (sessionId, toolUseId, requestId, turnId, providerId). */
const MAX_ID_CHARS = 256;
/** Cap on one ask-user answer / annotation value. */
const MAX_ANSWER_CHARS = 20_000;
/** Cap on entries in the ask-user answers/annotations records. */
const MAX_ANSWER_KEYS = 64;
/** Cap on entries in a tool-approval `updatedInput` object. */
const MAX_INPUT_KEYS = 256;
/** Cap on the serialized size of a tool-approval `updatedInput`. */
const MAX_INPUT_SERIALIZED_CHARS = 512_000;
/** Max JSON nesting depth accepted at the boundary. */
const MAX_JSON_DEPTH = 64;
/** base64 inflates ~4/3 over MAX_IMAGE_BYTES decoded bytes. */
const MAX_IMAGE_BASE64_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 8;

const id = z.string().min(1).max(MAX_ID_CHARS);

/** Decoded byte count of a base64 string (without decoding it). */
function decodedBase64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}

/**
 * Cardinality pre-check. A `.refine()` on a record runs AFTER every key and
 * value has been validated, so a 500k-key object burns hundreds of ms before
 * being rejected. This gate runs first and costs one Object.keys().
 */
function boundedRecord<T extends z.ZodTypeAny>(
  keySchema: z.ZodString,
  valueSchema: T,
  maxKeys: number,
  label: string,
) {
  return z
    .custom<Record<string, unknown>>(
      (val) =>
        typeof val === "object" &&
        val !== null &&
        !Array.isArray(val) &&
        Object.keys(val).length <= maxKeys,
      { message: `${label} must be an object with at most ${maxKeys} entries` },
    )
    .pipe(z.record(keySchema, valueSchema));
}

/** Depth of a parsed JSON value; bails out as soon as `max` is exceeded. */
function exceedsDepth(value: unknown, max: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > max) return true;
    if (Array.isArray(node)) {
      for (const child of node) stack.push({ node: child, depth: depth + 1 });
    } else if (node !== null && typeof node === "object") {
      for (const child of Object.values(node as Record<string, unknown>)) {
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return false;
}

// --- Client → Server frames ---

const chatImageAttachmentSchema = z
  .looseObject({
    // Canonical base64 only: no `data:` prefix (protocol.ts forbids it), no
    // stray characters, length a multiple of 4. A host that trusts
    // parseClientMessage must not have to re-check this itself.
    data: z
      .string()
      .min(1)
      .max(MAX_IMAGE_BASE64_CHARS)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, { message: "attachment data must be base64" })
      .refine((d) => d.length % 4 === 0, {
        message: "attachment data length must be a multiple of 4",
      }),
    mediaType: z.enum(ALLOWED_IMAGE_MEDIA_TYPES),
    fileId: z
      .string()
      .regex(/^[a-f0-9-]{36}$/)
      .optional(),
  })
  .refine((a) => decodedBase64Bytes(a.data) <= MAX_IMAGE_BYTES, {
    message: `image exceeds ${MAX_IMAGE_BYTES} decoded bytes`,
  });

/**
 * Is this a real BCP-47 tag / IANA zone, not merely tag-SHAPED?
 *
 * A character class is not enough here. These two values are the only
 * free-form strings that reach the agent's system prompt, and
 * `ignore-previous-instructions-now` is a perfectly well-formed sequence of
 * hyphen-separated ASCII — so the check has to be "does the platform's own
 * locale/timezone database accept this", which no instruction can satisfy.
 */
function isCanonicalLocale(tag: string): boolean {
  try {
    return Intl.getCanonicalLocales(tag).length === 1;
  } catch {
    return false;
  }
}

function isKnownTimeZone(zone: string): boolean {
  try {
    // Throws RangeError for anything the ICU database doesn't know.
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Client-reported device capabilities.
 *
 * Every field is an enum, a boolean, a bounded integer, or a string the
 * platform itself recognizes — because this object is rendered into the
 * agent's system prompt, and anything that can open an authenticated socket
 * would otherwise be writing system-prompt text.
 *
 * Unknown keys are STRIPPED rather than rejected, per the additive-only
 * protocol contract at the top of this file: a newer client that adds a field
 * must degrade on an older server, not fail to send every message.
 */
export const clientEnvironmentSchema = z.object({
  formFactor: z.enum(["phone", "tablet", "desktop"]),
  standalone: z.boolean().optional(),
  touch: z.boolean().optional(),
  camera: z.boolean().optional(),
  microphone: z.boolean().optional(),
  geolocation: z.boolean().optional(),
  share: z.boolean().optional(),
  shareFiles: z.boolean().optional(),
  viewportWidth: z.number().int().min(1).max(20_000).optional(),
  /** BCP-47, validated against Intl (en, en-GB, zh-Hans-CN). */
  locale: z
    .string()
    .max(35)
    .refine(isCanonicalLocale, { message: "not a valid BCP-47 locale" })
    .optional(),
  /** IANA zone, validated against the ICU database (Europe/Berlin, UTC). */
  timeZone: z
    .string()
    .max(64)
    .refine(isKnownTimeZone, { message: "not a known IANA time zone" })
    .optional(),
}) satisfies z.ZodType<ClientEnvironment>;

export const clientHelloSchema = z.looseObject({
  type: z.literal("client_hello"),
  protocolRev: z.number(),
  capabilities: z.record(z.string(), z.boolean()).optional(),
}) satisfies z.ZodType<ClientHello>;

export const messageSourceSchema = z.enum([
  "typed",
  "voice-dictate",
  "voice-conversation",
  "voice-context",
  "handoff",
]) satisfies z.ZodType<MessageSource>;

/**
 * `source` as a peer sends it. A value this build does not know reads as
 * absent (`typed`) rather than failing the frame: a newer client's source
 * must not cost its message, and a newer host's must not cost the history.
 */
const optionalMessageSource = messageSourceSchema.optional().catch(undefined);

/**
 * A locally answered command (#582). The id and the command are written into
 * the block the context travels in on the prompt, so both are restricted to
 * characters that cannot break out of it, and the context may not close it.
 */
export const localExchangeSchema = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  command: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  prompt: z.string().min(1).max(200),
  answer: z.unknown().refine(
    (value) => {
      try {
        const json = JSON.stringify(value);
        return json !== undefined && json.length <= MAX_LOCAL_ANSWER_CHARS;
      } catch {
        return false; // circular / non-serializable
      }
    },
    { message: `answer must serialize to at most ${MAX_LOCAL_ANSWER_CHARS} chars` },
  ),
  context: z
    .string()
    .max(MAX_LOCAL_CONTEXT_CHARS)
    .refine((text) => !text.includes(LOCAL_ANSWER_CLOSE), {
      message: `context may not contain ${LOCAL_ANSWER_CLOSE}`,
    }),
}) satisfies z.ZodType<LocalExchange>;

export const clientLocalExchangeSchema = z.looseObject({
  type: z.literal("local_exchange"),
  sessionId: id,
  exchange: localExchangeSchema,
}) satisfies z.ZodType<ClientLocalExchange>;

/** A client-minted handoff key: letters, digits, `-` and `_` (#61). */
const handoffIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);

export const handoffRequestSchema = z.looseObject({
  handoffId: handoffIdSchema,
  sourceSessionId: id,
  references: z.array(z.string().min(1).max(512)).max(HANDOFF_MAX_REFERENCES),
}) satisfies z.ZodType<HandoffRequest>;

export const clientHandoffPrepareSchema = z.looseObject({
  type: z.literal("handoff_prepare"),
  handoffId: handoffIdSchema,
  sourceSessionId: id,
  turns: z.number().int().min(0).max(1_000_000),
}) satisfies z.ZodType<ClientHandoffPrepare>;

export const clientHandoffPrepareCancelSchema = z.looseObject({
  type: z.literal("handoff_prepare_cancel"),
  handoffId: handoffIdSchema,
}) satisfies z.ZodType<ClientHandoffPrepareCancel>;

export const clientHandoffStatusSchema = z.looseObject({
  type: z.literal("handoff_status"),
  handoffId: handoffIdSchema,
}) satisfies z.ZodType<ClientHandoffStatus>;

const revisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** A saved draft revision a chat message was sent from (#979). */
export const draftRefSchema = z.looseObject({
  draftId: id,
  revision: revisionSchema,
}) satisfies z.ZodType<DraftRef>;

export const clientChatMessageSchema = z
  .looseObject({
    type: z.literal("chat_message"),
    historyOwnerId: id.optional(),
    shareId: z.string().uuid().optional(),
    profileDraftId: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
      .optional(),
    text: z.string().max(MAX_PROMPT_CHARS),
    sessionId: id.optional(),
    providerId: id.optional(),
    outputSpeed: outputSpeedSchema.optional(),
    draftId: id.optional(),
    requestId: id.optional(),
    thinkingLevel: thinkingLevelSchema.optional(),
    attachments: z.array(chatImageAttachmentSchema).max(MAX_IMAGES_PER_MESSAGE).optional(),
    files: z
      .array(z.object({ kind: z.literal("file"), path: z.string().min(1).max(512) }))
      .max(10)
      .optional(),
    attachmentRefs: z
      .array(
        z.object({ kind: z.literal("attachment"), fileId: z.string().regex(/^[a-f0-9-]{36}$/) }),
      )
      .max(10)
      .optional(),
    client: clientEnvironmentSchema.optional(),
    source: optionalMessageSource,
    localExchanges: z.array(localExchangeSchema).max(MAX_LOCAL_EXCHANGES_PER_MESSAGE).optional(),
    handoff: handoffRequestSchema.optional(),
    draftRef: draftRefSchema.optional(),
  })
  .refine(
    (m) =>
      (m.attachments ?? []).reduce((sum, a) => sum + decodedBase64Bytes(a.data), 0) <=
      MAX_TOTAL_IMAGE_BYTES,
    { message: `attachments exceed ${MAX_TOTAL_IMAGE_BYTES} total decoded bytes` },
  )
  .refine((m) => !m.historyOwnerId || (!m.sessionId && !m.shareId && !m.handoff), {
    message: "Retained conversation adoption requires a new plain chat",
  })
  .refine((m) => !(m.shareId && m.handoff), {
    message: "A share start cannot also create a handoff",
  }) satisfies z.ZodType<ClientChatMessage>;

const approvalChannelSchema = z.enum(["card", "voice"]) satisfies z.ZodType<ApprovalChannel>;
export const networkApprovalScopeSchema = z.enum([
  "once",
  "origin",
  "session",
]) satisfies z.ZodType<NetworkApprovalScope>;
export const toolResolutionExpiryCauseSchema = z.enum([
  "safety_changed",
  "turn_ended",
  "grant_storage_failed",
  "operation_cancelled",
]) satisfies z.ZodType<ToolResolutionExpiryCause>;
export const networkApprovalOfferSchema = z.looseObject({
  transport: z.enum(["http", "connect"]),
  scheme: z.enum(["http", "https", "connect"]),
  host: z.string().min(1).max(255),
  port: z.number().int().min(1).max(65535),
  managedReference: z.boolean().optional(),
  scopes: z.array(networkApprovalScopeSchema).max(8),
  suspendedGrant: z.boolean().optional(),
  classes: z.array(z.string().min(1).max(64)).max(32).optional(),
}) satisfies z.ZodType<NetworkApprovalOffer>;

export const networkGrantViewSchema = z.looseObject({
  grantId: id,
  scope: z.enum(["origin", "session"]),
  origin: z.string().min(1).max(512).optional(),
  transport: z.enum(["http", "connect"]).optional(),
  scheme: z.enum(["http", "https", "connect"]).optional(),
  host: z.string().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  grantedClasses: z.array(z.string().min(1).max(64)).max(32),
  suspended: z.boolean(),
  createdAt: z.number().int().nonnegative(),
}) satisfies z.ZodType<NetworkGrantView>;

export const sessionNetworkGrantsResponseSchema = z.looseObject({
  sessionId: id,
  grants: z.array(networkGrantViewSchema).max(256),
}) satisfies z.ZodType<SessionNetworkGrantsResponse>;

export const serverNetworkGrantsSchema = z.looseObject({
  type: z.literal("network_grants"),
  sessionId: id,
  grants: z.array(networkGrantViewSchema).max(256),
}) satisfies z.ZodType<ServerNetworkGrants>;

export const clientToolApprovalSchema = z.looseObject({
  type: z.literal("tool_approval"),
  toolUseId: id,
  // Forwarded verbatim into the backend's permission decision (and from
  // there into an agent SDK's serializer), so it must be bounded on every
  // axis: key length, cardinality, and total serialized size.
  updatedInput: boundedRecord(
    z.string().max(MAX_ANSWER_CHARS),
    z.unknown(),
    MAX_INPUT_KEYS,
    "updatedInput",
  )
    .refine(
      (val) => {
        try {
          return JSON.stringify(val).length <= MAX_INPUT_SERIALIZED_CHARS;
        } catch {
          return false; // circular / non-serializable
        }
      },
      { message: `updatedInput must serialize to at most ${MAX_INPUT_SERIALIZED_CHARS} chars` },
    )
    .optional(),
  always: z.boolean().optional(),
  forSession: z.boolean().optional(),
  channel: approvalChannelSchema.optional(),
  turnId: id.optional(),
  revision: id.optional(),
  networkScope: networkApprovalScopeSchema.optional(),
}) satisfies z.ZodType<ClientToolApproval>;

export const clientToolDenialSchema = z.looseObject({
  type: z.literal("tool_denial"),
  toolUseId: id,
  message: z.string().max(MAX_ANSWER_CHARS),
  channel: approvalChannelSchema.optional(),
  turnId: id.optional(),
  revision: id.optional(),
}) satisfies z.ZodType<ClientToolDenial>;

export const clientCancelSchema = z.looseObject({
  type: z.literal("cancel"),
  sessionId: id.optional(),
}) satisfies z.ZodType<ClientCancelRequest>;

export const clientSessionResumeSchema = z.looseObject({
  type: z.literal("session_resume"),
  sessionId: id,
}) satisfies z.ZodType<ClientSessionResume>;

const askUserAnnotationSchema = z.looseObject({
  preview: z.string().max(MAX_ANSWER_CHARS).optional(),
  notes: z.string().max(MAX_ANSWER_CHARS).optional(),
}) satisfies z.ZodType<AskUserAnnotation>;

/** Rev-5 delivery fields shared by the four ask answers (#910). */
const askAnswerBinding = {
  submissionId: id.optional(),
  sessionId: id.optional(),
};

export const clientAskUserResponseSchema = z.looseObject({
  type: z.literal("ask_user_response"),
  requestId: id,
  ...askAnswerBinding,
  answers: boundedRecord(
    z.string().max(MAX_ANSWER_CHARS),
    z.string().max(MAX_ANSWER_CHARS),
    MAX_ANSWER_KEYS,
    "answers",
  ),
  annotations: boundedRecord(
    z.string().max(MAX_ANSWER_CHARS),
    askUserAnnotationSchema,
    MAX_ANSWER_KEYS,
    "annotations",
  ).optional(),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientAskUserResponse>;

export const clientAskUserCancelSchema = z.looseObject({
  type: z.literal("ask_user_cancel"),
  requestId: id,
  reason: z.string().max(MAX_ANSWER_CHARS).optional(),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientAskUserCancel>;

/**
 * The answers to an `ask_user_list_request`, keyed by item id. The tool caps a
 * list at 30 items, so 64 keys is the same bound `ask_user` uses with room to
 * spare; which ids and labels are real is the handler's check, against the
 * request it holds.
 */
export const clientAskUserListResponseSchema = z.looseObject({
  type: z.literal("ask_user_list_response"),
  requestId: id,
  ...askAnswerBinding,
  answers: boundedRecord(
    z.string().max(MAX_ANSWER_CHARS),
    z.string().max(MAX_ANSWER_CHARS),
    MAX_ANSWER_KEYS,
    "answers",
  ),
  notes: boundedRecord(
    z.string().max(MAX_ANSWER_CHARS),
    z.string().max(MAX_ANSWER_CHARS),
    MAX_ANSWER_KEYS,
    "notes",
  ).optional(),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientAskUserListResponse>;

export const clientAskUserFormResponseSchema = z.looseObject({
  type: z.literal("ask_user_form_response"),
  requestId: id,
  ...askAnswerBinding,
  answers: z.custom<AskUserFormAnswers>(
    (value) =>
      z.record(z.string().min(1).max(64), ASK_USER_FORM_ANSWER_SCHEMA).safeParse(value).success,
  ),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientAskUserFormResponse>;

export const clientAskUserRankResponseSchema = z.looseObject({
  type: z.literal("ask_user_rank_response"),
  requestId: id,
  ...askAnswerBinding,
  order: z.array(z.string().min(1).max(64)).min(2).max(15),
  unchanged: z.boolean(),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientAskUserRankResponse>;

export const clientAskAnswerStatusSchema = z.looseObject({
  type: z.literal("ask_answer_status"),
  requestId: id,
  submissionId: id,
  sessionId: id.optional(),
}) satisfies z.ZodType<ClientAskAnswerStatus>;

export const clientPingSchema = z.looseObject({
  type: z.literal("ping"),
  probeId: id,
}) satisfies z.ZodType<ClientPing>;

const geoCoordsSchema = z.looseObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().nonnegative(),
  altitude: z.number().nullable().optional(),
  altitudeAccuracy: z.number().nullable().optional(),
  heading: z.number().nullable().optional(),
  speed: z.number().nullable().optional(),
});

export const clientLocationResponseSchema = z.looseObject({
  type: z.literal("location_response"),
  requestId: id,
  coords: geoCoordsSchema,
  // Epoch millis, bounded by the JS Date range so a backend formatting it
  // can't hit a RangeError.
  timestamp: z.number().int().min(0).max(8.64e15),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientLocationResponse>;

export const clientLocationErrorSchema = z.looseObject({
  type: z.literal("location_error"),
  requestId: id,
  code: z.number().int().min(0).max(3),
  message: z.string().max(MAX_ANSWER_CHARS),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientLocationError>;

/**
 * A mask is a PNG of the same dimensions as the image it covers. Bounded by the
 * same decoded-byte budget as a chat image: a mask is mostly flat colour and
 * compresses hard, so anything near this ceiling is not a mask.
 */
export const clientMaskResponseSchema = z.looseObject({
  type: z.literal("mask_response"),
  requestId: id,
  maskPng: z
    .string()
    .max(MAX_IMAGE_BASE64_CHARS)
    .refine((b64) => decodedBase64Bytes(b64) <= MAX_IMAGE_BYTES, {
      message: `mask exceeds ${MAX_IMAGE_BYTES} decoded bytes`,
    }),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientMaskResponse>;

export const clientMaskErrorSchema = z.looseObject({
  type: z.literal("mask_error"),
  requestId: id,
  code: z.enum(["cancelled", "failed"]),
  message: z.string().max(MAX_ANSWER_CHARS),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientMaskError>;

/** The decline only: the layer itself is uploaded over HTTP (#3975). */
export const clientMarkupErrorSchema = z.looseObject({
  type: z.literal("markup_error"),
  requestId: id,
  code: z.enum(["cancelled", "failed"]),
  message: z.string().max(MAX_ANSWER_CHARS),
  turnId: id.optional(),
}) satisfies z.ZodType<ClientMarkupError>;

const activityView = z.enum(["index", "session", "run"]);

export const clientActivitySubscribeSchema = z.looseObject({
  type: z.literal("activity_subscribe"),
  view: activityView,
  sessionId: id.optional(),
  runId: id.optional(),
}) satisfies z.ZodType<ClientActivitySubscribe>;

export const clientActivityUnsubscribeSchema = z.looseObject({
  type: z.literal("activity_unsubscribe"),
  view: activityView,
  sessionId: id.optional(),
  runId: id.optional(),
}) satisfies z.ZodType<ClientActivityUnsubscribe>;

export const clientRetryTurnSchema = z.looseObject({
  type: z.literal("retry_turn"),
  sessionId: id,
  failedTurnId: id,
  requestId: id,
}) satisfies z.ZodType<ClientRetryTurn>;
export const clientRetryStatusSchema = z.looseObject({
  type: z.literal("retry_status"),
  sessionId: id,
  requestId: id,
}) satisfies z.ZodType<ClientRetryStatus>;

// --- Durable inbox submissions: a separate strict authority boundary ---

export const inboxViewSchema = z.enum(["queue", "actions"]) satisfies z.ZodType<InboxView>;
export const inboxQueueStatusSchema = z.enum([
  "scheduled",
  "ready",
  "claimed",
  "done",
  "blocked",
  "failed",
  "superseded",
  "expired",
  "dropped",
]) satisfies z.ZodType<InboxQueueStatus>;
export const inboxActionStatusSchema = z.enum([
  "pending",
  "snoozed",
  "resolved",
  "dismissed",
  "expired",
  "dropped",
]) satisfies z.ZodType<InboxActionStatus>;
export const inboxDismissReasonSchema = z.enum([
  "dont_ask_again",
  "wrong_call",
  "need_more_info",
  "no_longer_relevant",
]) satisfies z.ZodType<InboxDismissReason>;
const inboxTime = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const inboxSeq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const inboxText = z.string().min(1).max(MAX_PROMPT_CHARS);
const inboxTargetPath = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !/[\\\x00-\x1f\x7f]/.test(path) &&
      !path.startsWith("/") &&
      !/^[a-zA-Z]:/.test(path) &&
      path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
    "Expected a canonical brain-relative target path",
  );

// Tool-specific input is inert JSON. Deny authority fields even when nested
// inside it; arbitrary JSON must not become a second route around strictObject.
const inboxAuthorityKeys = new Set([
  "trust",
  "trustclass",
  "profile",
  "profileid",
  "providerid",
  "principal",
  "principalid",
  "allowedtools",
  "toolpolicy",
  "capability",
  "capabilities",
  "grant",
  "grants",
  "enforceallowedtools",
  "nograntsurface",
  "authority",
  "envelope",
]);
function isInboxOperationInput(input: Record<string, unknown>): boolean {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: input, depth: 0 }];
  const seen = new Set<object>();
  while (stack.length) {
    const { value, depth } = stack.pop()!;
    if (depth > MAX_JSON_DEPTH) return false;
    if (value === null || typeof value === "string" || typeof value === "boolean") continue;
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) stack.push({ value: entry, depth: depth + 1 });
    } else {
      if (
        Object.getPrototypeOf(value) !== Object.prototype &&
        Object.getPrototypeOf(value) !== null
      )
        return false;
      for (const [key, entry] of Object.entries(value)) {
        if (inboxAuthorityKeys.has(key.replace(/[_-]/g, "").toLowerCase())) return false;
        stack.push({ value: entry, depth: depth + 1 });
      }
    }
  }
  return true;
}

export const inboxOperationSchema = z.strictObject({
  toolName: id,
  input: z
    .record(z.string(), z.unknown())
    .refine(isInboxOperationInput, "Expected authority-free JSON input"),
  targetPath: inboxTargetPath,
}) satisfies z.ZodType<InboxOperation>;
export const inboxWorkPayloadSchema = z.strictObject({
  instruction: inboxText,
  operation: inboxOperationSchema.optional(),
}) satisfies z.ZodType<InboxWorkPayload>;
export const hygieneInputSchema = z.union([
  z.string().max(4096),
  z.array(z.string().max(256)).max(128),
  z.null(),
]);
export const hygieneDiffSchema = z.strictObject({
  path: inboxTargetPath,
  before: z.string().max(MAX_PROMPT_CHARS),
  after: z.string().max(MAX_PROMPT_CHARS),
  changes: z
    .array(
      z.strictObject({
        before: z.string().max(MAX_PROMPT_CHARS),
        after: z.string().max(MAX_PROMPT_CHARS),
        line: z.number().int().min(1),
      }),
    )
    .max(1024),
}) satisfies z.ZodType<HygieneDiff>;
export const hygieneEffectSchema = z.strictObject({
  kind: z.literal("hygiene"),
  operation: z.enum([
    "resolve",
    "check",
    "undo",
    "dismiss",
    "snooze",
    "defer",
    "media-delete",
    "media-move",
    "media-persist",
    "media-keep-copy",
  ]),
  findingId: id,
  fingerprint: id,
  handler: id.optional(),
  input: hygieneInputSchema.optional(),
  previewToken: id.optional(),
  undoToken: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  destination: z.string().min(1).max(4096).optional(),
  premiseDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  approvedBy: id.optional(),
}) satisfies z.ZodType<HygieneEffect>;
const mediaPath = z.string().min(1).max(4096);
const sha256OrNull = z
  .string()
  .regex(/^([a-f0-9]{64}|directory)$/)
  .nullable();
export const hygieneMediaRefusalSchema = z.strictObject({
  code: z.string().min(1).max(64),
  path: z.string().max(65_536).optional(),
  line: z.number().int().min(1).optional(),
  limit: z.string().max(64).optional(),
  effective: z.number().int().min(0).optional(),
  observed: z.number().int().min(0).optional(),
}) satisfies z.ZodType<HygieneMediaRefusal>;
const listClass = z.enum(["TRACK", "ARTIFACT", "SENSITIVE"]).nullable();
export const hygieneMediaMatchesSchema = z.strictObject({
  pattern: z.string().min(1).max(4096),
  anyFolder: z.boolean(),
  count: z.number().int().min(0),
  bytes: z.number().int().min(0),
  changed: z.number().int().min(0),
  ignoredStill: z.number().int().min(0),
  sensitive: z.number().int().min(0),
  largest: z
    .array(
      z.strictObject({
        path: mediaPath,
        bytes: z.number().int().min(0).nullable(),
        before: listClass,
        after: listClass,
      }),
    )
    .max(5),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}) satisfies z.ZodType<HygieneMediaMatches>;
const probeValue = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).nullable();
export const hygieneMediaProbeSchema = z.strictObject({
  width: probeValue,
  height: probeValue,
  durationMs: probeValue,
}) satisfies z.ZodType<HygieneMediaProbe>;
/** A media plan as the CLI previews it; unknown CLI keys are dropped, every kept one is bounded. */
export const hygieneMediaPlanSchema = z.object({
  action: z.enum(["delete", "move", "persist", "keep-copy"]),
  premiseDigest: z.string().regex(/^[a-f0-9]{64}$/),
  destination: mediaPath.nullable(),
  files: z
    .array(
      z.strictObject({
        path: mediaPath,
        role: z.enum(["source", "destination", "note", "config", "directory"]),
        before: sha256OrNull,
        after: sha256OrNull,
        bytes: z.number().int().min(0),
      }),
    )
    .max(10_000),
  captureBytes: z.number().int().min(0),
  links: z.strictObject({
    state: z.enum(["linked", "unlinked", "unknown"]),
    conversations: z.number().int().min(0),
  }),
  references: z.strictObject({ complete: z.boolean(), count: z.number().int().min(0) }),
  rewrites: z
    .array(
      z.strictObject({
        note: mediaPath,
        line: z.number().int().min(1),
        kind: z.string().max(32),
        before: z.string().max(4096),
        after: z.string().max(4096),
      }),
    )
    .max(10_000),
  blockers: z
    .array(
      z.strictObject({
        note: mediaPath,
        line: z.number().int().min(1),
        kind: z.string().max(32),
        target: z.string().max(65_536),
      }),
    )
    .max(10_000),
  configDiff: z
    .strictObject({
      path: mediaPath,
      track: z.strictObject({
        before: z.array(z.string().max(4096)).max(10_000),
        after: z.array(z.string().max(4096)).max(10_000),
      }),
      ignore: z.strictObject({
        before: z.array(z.string().max(4096)).max(10_000),
        after: z.array(z.string().max(4096)).max(10_000),
      }),
    })
    .nullable(),
  // Additive (#2781): a broader config change and what its approval binds; a CLI before it omits them.
  scope: z.enum(["exact", "pattern"]).nullable().optional(),
  pattern: z.string().min(1).max(4096).nullable().optional(),
  ignoreAdjust: z.string().min(1).max(4096).nullable().optional(),
  matches: z
    .strictObject({
      track: hygieneMediaMatchesSchema,
      ignore: hygieneMediaMatchesSchema.nullable(),
    })
    .nullable()
    .optional(),
  approvalDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
  copy: z
    .strictObject({
      bytes: z.number().int().min(0),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      diskFreeAdvisory: z.number().min(0).nullable(),
    })
    .nullable(),
  // Additive (#2781): the source's header facts; a CLI before it omits them.
  media: hygieneMediaProbeSchema.nullable().optional(),
  resultClass: z.enum(["TRACK", "ARTIFACT"]).nullable(),
  refusals: z.array(hygieneMediaRefusalSchema).max(10_000),
}) satisfies z.ZodType<HygieneMediaPlan>;
export const hygieneMediaReceiptSchema = z.strictObject({
  journalId: z.string().regex(/^[A-Za-z0-9._-]{16,96}$/),
  action: z.enum(["delete", "move", "persist", "keep-copy"]),
  outcome: z.enum([
    "pending",
    "applied",
    "kept",
    "compensated",
    "partial",
    "refused",
    "stale",
    "undone",
  ]),
  reason: z.string().max(4096).optional(),
  refusals: z.array(hygieneMediaRefusalSchema).max(10_000).optional(),
  files: z
    .array(
      z.strictObject({
        path: mediaPath,
        state: z.enum([
          "created",
          "changed",
          "removed",
          "restored",
          "unchanged",
          "left-changed",
          "conflict",
        ]),
      }),
    )
    .max(10_000),
  copySha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  undo: z.strictObject({
    available: z.boolean(),
    reason: z.string().max(4096).optional(),
    path: mediaPath.optional(),
  }),
}) satisfies z.ZodType<HygieneMediaReceipt>;
export const hygieneOutcomeSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum([
    "applying",
    "fixed",
    "stale",
    "refused",
    "check_failed",
    "still_detected",
    "not_detected",
    "undone",
    "dismissed",
    "snoozed",
    "superseded",
    "deferred",
    "kept",
  ]),
  supersededBy: id.optional(),
  reason: z.string().max(4096).optional(),
  code: z.string().max(4096).optional(),
  undoToken: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  fieldError: z.strictObject({ field: id, message: z.string().max(4096) }).optional(),
  media: hygieneMediaReceiptSchema.optional(),
}) satisfies z.ZodType<NonNullable<HygieneAction["outcome"]>>;
export const hygieneActionSchema = z.strictObject({
  findingId: id,
  fingerprint: id,
  finding: z.record(z.string(), z.unknown()),
  outcome: hygieneOutcomeSchema.optional(),
}) satisfies z.ZodType<HygieneAction>;
export const hygieneReviewCountsSchema = z.strictObject({
  eligibleRemaining: inboxSeq,
  fixed: inboxSeq,
  dismissed: inboxSeq,
  snoozed: inboxSeq,
  nextSnoozeDueAt: z.string().nullable(),
  informationalNotShown: inboxSeq,
  kept: inboxSeq.default(0),
});
export const hygieneReviewStateSchema = z.strictObject({
  version: z.literal(1),
  status: z.enum(["idle", "active", "paused", "complete", "blocked"]),
  position: inboxSeq,
  fixed: inboxSeq,
  dismissed: inboxSeq,
  snoozed: inboxSeq,
  pendingActionId: id.optional(),
  pauseReason: z
    .strictObject({
      kind: z.literal("actions-limit"),
      retiredActionId: id,
      retirementReceiptId: id,
    })
    .optional(),
  counts: hygieneReviewCountsSchema.optional(),
  blocker: z.record(z.string(), z.unknown()).optional(),
  // Additive in #2780: a row stored before these fields parses with their defaults.
  kept: inboxSeq.default(0),
  pass: inboxSeq.default(0),
  deferred: z
    .array(z.strictObject({ findingId: id, fingerprint: id }))
    .max(10_000)
    .default([]),
  media: z
    .strictObject({ awaitingReview: inboxSeq, setAside: inboxSeq, kept: inboxSeq })
    .optional(),
}) satisfies z.ZodType<HygieneReviewState>;
export const hygieneReviewCommandSchema = z.strictObject({
  operation: z.enum(["start", "pause", "resume", "refresh"]),
}) satisfies z.ZodType<HygieneReviewCommand>;
/** Undo from review (#2781): the media receipt's journal ID, as `createMediaEffects` issues it. */
export const hygieneReviewMediaUndoCommandSchema = z.strictObject({
  operation: z.literal("undo-media"),
  journalId: z.string().regex(/^[A-Za-z0-9._-]{16,96}$/),
}) satisfies z.ZodType<HygieneReviewMediaUndoCommand>;
/** Every body `POST /hygiene/review` accepts. */
export const hygieneReviewRequestSchema = z.union([
  hygieneReviewCommandSchema,
  hygieneReviewMediaUndoCommandSchema,
]) satisfies z.ZodType<HygieneReviewRequest>;
export const hygienePreviewRequestSchema = z.strictObject({
  itemId: id,
  optionId: id,
  expectedVersion: z.number().int().min(1),
  input: hygieneInputSchema,
  // Additive (#2781, rev 5 §9): echoed in the response.
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .optional(),
}) satisfies z.ZodType<HygienePreviewRequest>;
const enqueueEffectSchema = z.strictObject({
  kind: z.literal("enqueue"),
  payload: inboxWorkPayloadSchema,
});
const cancelBlockedEffectSchema = z.strictObject({ kind: z.literal("cancel_blocked") });
const snoozeEffectSchema = z.strictObject({ kind: z.literal("snooze") });
const dismissEffectSchema = z.strictObject({
  kind: z.literal("dismiss"),
  reason: inboxDismissReasonSchema.optional(),
});
const writePolicyEffectSchema = z.strictObject({
  kind: z.literal("write_policy"),
  policy: z.strictObject({
    slug: z
      .string()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .max(128),
    content: inboxText,
  }),
});
const openSessionEffectSchema = z.strictObject({
  kind: z.literal("open_session"),
  seed: z.strictObject({ prompt: inboxText }),
});
/** All seven data variants; this is NOT the schema for v1 execution. */
export const resolutionEffectSchema = z.discriminatedUnion("kind", [
  hygieneEffectSchema,
  enqueueEffectSchema,
  cancelBlockedEffectSchema,
  snoozeEffectSchema,
  dismissEffectSchema,
  writePolicyEffectSchema,
  openSessionEffectSchema,
]) satisfies z.ZodType<ResolutionEffect>;
/** Use at creation/application in v1: deferred kinds fail validation. */
export const v1ResolutionEffectSchema = z.discriminatedUnion("kind", [
  hygieneEffectSchema,
  enqueueEffectSchema,
  cancelBlockedEffectSchema,
  snoozeEffectSchema,
  dismissEffectSchema,
]) satisfies z.ZodType<V1ResolutionEffect>;
export const inboxOptionSchema = z.strictObject({
  id,
  label: inboxText,
  effect: resolutionEffectSchema,
  input: z
    .strictObject({
      type: z.enum(["none", "string", "enum", "date", "strings", "path"]),
      values: z.array(z.string()).optional(),
      example: z.string().optional(),
    })
    .optional(),
  preview: hygieneDiffSchema.optional(),
  media: hygieneMediaPlanSchema.optional(),
}) satisfies z.ZodType<InboxOption>;

// Compare exact JSON values, independent of object key order. An approved
// operation binds the entire input and target, rather than just a tool name.
function sameInboxInput(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, i) => sameInboxInput(value, right[i]))
    );
  }
  const a = Object.keys(left),
    b = Object.keys(right);
  return (
    a.length === b.length &&
    a.every(
      (key) =>
        Object.hasOwn(right, key) &&
        sameInboxInput(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key],
        ),
    )
  );
}

/**
 * Validate v1 data against a server-owned set of exact permitted operations.
 * This does not mint authority or prove runtime containment. The server must
 * derive/revalidate that set for the principal and thread at each application.
 */
export function validateResolutionEffect(
  value: unknown,
  allowedOperations: readonly InboxOperation[],
  options: { hygiene?: boolean } = {},
): ParseFrameResult<V1ResolutionEffect> {
  const parsed = v1ResolutionEffectSchema.safeParse(value);
  if (!parsed.success) return { ok: false, error: "Invalid or unavailable v1 resolution effect" };
  const effect = parsed.data;
  if (effect.kind === "hygiene" && !options.hygiene)
    return { ok: false, error: "Hygiene effects require the human review coordinator" };
  if (effect.kind === "enqueue" && effect.payload.operation) {
    const operation = effect.payload.operation;
    if (
      !allowedOperations.some(
        (allowed) =>
          allowed.toolName === operation.toolName &&
          allowed.targetPath === operation.targetPath &&
          sameInboxInput(allowed.input, operation.input),
      )
    ) {
      return { ok: false, error: "Requested operation is outside the thread envelope" };
    }
  }
  return { ok: true, message: effect };
}

export const clientInboxResolveSchema = z.strictObject({
  type: z.literal("inbox_resolve"),
  itemId: id,
  optionId: id,
  reason: inboxDismissReasonSchema.optional(),
  input: hygieneInputSchema.optional(),
}) satisfies z.ZodType<ClientInboxResolve>;
export const clientInboxSnoozeSchema = z.strictObject({
  type: z.literal("inbox_snooze"),
  itemId: id,
}) satisfies z.ZodType<ClientInboxSnooze>;
export const clientInboxSubscribeSchema = z.strictObject({
  type: z.literal("inbox_subscribe"),
  view: inboxViewSchema,
  threadId: id.optional(),
}) satisfies z.ZodType<ClientInboxSubscribe>;
export const clientInboxUnsubscribeSchema = z.strictObject({
  type: z.literal("inbox_unsubscribe"),
  view: inboxViewSchema,
  threadId: id.optional(),
}) satisfies z.ZodType<ClientInboxUnsubscribe>;

// --- Live conversation (additive, #957) ---

/** Canonical base64 whose decoded size is a whole number of PCM16 samples within the chunk cap. */
const conversationPcmSchema = z
  .string()
  .min(4)
  .max(Math.ceil((CONVERSATION_LIMITS.maxAudioChunkBytes * 4) / 3) + 8)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/, { message: "pcm must be base64" })
  .refine((d) => d.length % 4 === 0, { message: "pcm length must be a multiple of 4" })
  .refine((d) => decodedBase64Bytes(d) <= CONVERSATION_LIMITS.maxAudioChunkBytes, {
    message: `pcm exceeds ${CONVERSATION_LIMITS.maxAudioChunkBytes} decoded bytes`,
  })
  .refine((d) => decodedBase64Bytes(d) % 2 === 0, {
    message: "pcm must hold whole 16-bit samples",
  });

/** Sample rates a conversation accepts; providers declare which one they use. */
export const conversationSampleRateSchema = z.number().int().min(8_000).max(48_000);
const conversationSequence = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const conversationEpoch = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const conversationPlaybackSchema = z.enum(["played", "discarded", "unknown"]);
const sampleRangeSchema = z
  .looseObject({ start: z.number().int().min(0), end: z.number().int().min(0) })
  .refine((r) => r.end >= r.start, { message: "end must not precede start" });

export const clientDialogueReadSchema = z
  .looseObject({
    type: z.literal("dialogue_read"),
    requestId: id,
    cursor: z.string().max(2048).optional(),
    sessionId: id.optional(),
    ownerId: id.optional(),
    before: conversationSequence.optional(),
    through: conversationSequence.optional(),
    generation: conversationEpoch.optional(),
  })
  .refine((v) => !!v.sessionId !== !!v.ownerId) satisfies z.ZodType<ClientDialogueRead>;

export const clientConversationStartSchema = z.looseObject({
  disclosed: z.lazy(() => conversationProfileSchema).optional(),
  providerId: id.optional(),
  personaRef: z.lazy(() => conversationPersonaRefSchema).optional(),
  type: z.literal("conversation_start"),
  historyOwnerId: id.optional(),
  contextualTasks: z.boolean().optional(),
  requestId: id.optional(),
  agentProviderId: id.optional(),
  conversationId: id.optional(),
  sessionId: id.optional(),
}) satisfies z.ZodType<ClientConversationStart>;

export const clientConversationAudioSchema = z.looseObject({
  type: z.literal("conversation_audio"),
  conversationId: id,
  epoch: conversationEpoch,
  utteranceId: id,
  sequence: conversationSequence,
  rate: conversationSampleRateSchema,
  pcm: conversationPcmSchema,
}) satisfies z.ZodType<ClientConversationAudio>;

export const clientConversationEndpointSchema = z.looseObject({
  type: z.literal("conversation_endpoint"),
  conversationId: id,
  epoch: conversationEpoch,
  utteranceId: id,
}) satisfies z.ZodType<ClientConversationEndpoint>;

export const clientConversationCommitSchema = z.looseObject({
  type: z.literal("conversation_commit"),
  conversationId: id,
  epoch: conversationEpoch,
  utteranceId: id,
  requestId: id,
  text: z
    .string()
    .max(CONVERSATION_LIMITS.maxCommitChars)
    .refine((t) => t.trim().length > 0, {
      message: "text must not be empty",
    }),
}) satisfies z.ZodType<ClientConversationCommit>;

export const clientConversationPlaybackSchema = z.looseObject({
  type: z.literal("conversation_playback"),
  conversationId: id,
  epoch: conversationEpoch,
  outputId: id,
  playback: conversationPlaybackSchema,
  playedSamples: sampleRangeSchema.optional(),
}) satisfies z.ZodType<ClientConversationPlayback>;

export const clientConversationStopSchema = z.looseObject({
  type: z.literal("conversation_stop"),
  conversationId: id,
  resumable: z.boolean().optional(),
}) satisfies z.ZodType<ClientConversationStop>;

const clientScopeDecisionSchema = z.strictObject({
  type: z.literal("scope_decision"),
  sessionId: id,
  turnId: id,
  eventId: id,
  submissionId: id,
  action: z.enum(["continue", "stop", "readback"]),
}) satisfies z.ZodType<import("./protocol.js").ClientScopeDecision>;
export const clientTurnTimingSchema = z.strictObject({
  sendToFirstHostFrameMs: z.number().nonnegative(),
  sendToFirstContentFrameMs: z.number().nonnegative().optional(),
  lastContentFrameToIdleMs: z.number().nonnegative().optional(),
  sendToFirstPhaseStatusFrameMs: z.number().nonnegative().optional(),
}) satisfies z.ZodType<import("./protocol.js").ClientTurnTiming>;
const clientTurnReceiptSchema = z.strictObject({
  type: z.literal("client_turn_receipt"),
  turnId: id,
  timing: clientTurnTimingSchema,
}) satisfies z.ZodType<import("./protocol.js").ClientTurnReceipt>;
export const clientMessageSchema = z.discriminatedUnion("type", [
  clientScopeDecisionSchema,
  clientTurnReceiptSchema,
  clientRetryTurnSchema,
  clientRetryStatusSchema,
  clientHelloSchema,
  clientChatMessageSchema,
  clientToolApprovalSchema,
  clientToolDenialSchema,
  clientCancelSchema,
  clientSessionResumeSchema,
  clientAskUserResponseSchema,
  clientAskUserCancelSchema,
  clientAskUserListResponseSchema,
  clientAskUserRankResponseSchema,
  clientAskUserFormResponseSchema,
  clientAskAnswerStatusSchema,
  clientPingSchema,
  clientLocationResponseSchema,
  clientLocationErrorSchema,
  clientMaskResponseSchema,
  clientMaskErrorSchema,
  clientMarkupErrorSchema,
  clientActivitySubscribeSchema,
  clientActivityUnsubscribeSchema,
  clientLocalExchangeSchema,
  clientHandoffPrepareSchema,
  clientHandoffPrepareCancelSchema,
  clientHandoffStatusSchema,
  clientInboxResolveSchema,
  clientInboxSnoozeSchema,
  clientInboxSubscribeSchema,
  clientInboxUnsubscribeSchema,
  clientSafetyReadSchema,
  clientSafetySubscribeSchema,
  clientSafetyUnsubscribeSchema,
  clientDialogueReadSchema,
  clientConversationStartSchema,
  clientConversationAudioSchema,
  clientConversationEndpointSchema,
  clientConversationCommitSchema,
  clientConversationPlaybackSchema,
  clientConversationStopSchema,
]) satisfies z.ZodType<ClientMessage>;

// --- Boundary helper ---

/**
 * UTF-8 byte length, without `Buffer`.
 *
 * These parsers run on BOTH ends of the socket, and the client end is a
 * browser bundle: reaching for Node's `Buffer` here made `ui-react` fail to
 * compile the moment it imported the SDK client, which is the build telling us
 * a browser package had picked up a Node global. `TextEncoder` is in every
 * runtime this ships to.
 */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type ParseFrameResult<T> =
  | { ok: true; message: T }
  | { ok: false; error: string; frameType?: "client_turn_receipt" };

/**
 * Parse + validate one inbound client frame. The single entry point a server
 * should feed raw WS data through: enforces the byte cap (BEFORE decoding
 * binary input to a string), JSON-decodes, and schema-validates. Never
 * throws. Servers should ALSO set a socket-level max payload so oversized
 * frames are dropped before they are materialized at all.
 */
export function parseClientMessage(
  raw: string | ArrayBufferView | ArrayBuffer,
): ParseFrameResult<ClientMessage> {
  // Binary input: reject on raw byte length without decoding.
  if (typeof raw !== "string") {
    if (raw.byteLength > MAX_CLIENT_FRAME_BYTES) {
      return { ok: false, error: `Frame exceeds ${MAX_CLIENT_FRAME_BYTES} bytes` };
    }
  }
  const text =
    typeof raw === "string"
      ? raw
      : // ArrayBuffer or any view over one (Uint8Array, DataView, Buffer) —
        // decoding a view via toString() would stringify the byte list.
        new TextDecoder().decode(raw as unknown as ArrayBuffer);
  if (typeof raw === "string" && utf8ByteLength(text) > MAX_CLIENT_FRAME_BYTES) {
    return { ok: false, error: `Frame exceeds ${MAX_CLIENT_FRAME_BYTES} bytes` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "Frame is not valid JSON" };
  }
  const frameType =
    json && typeof json === "object" && (json as { type?: unknown }).type === "client_turn_receipt"
      ? { frameType: "client_turn_receipt" as const }
      : {};
  if (frameType.frameType && utf8ByteLength(text) > MAX_CLIENT_TURN_RECEIPT_BYTES)
    return {
      ok: false,
      error: `Receipt exceeds ${MAX_CLIENT_TURN_RECEIPT_BYTES} bytes`,
      ...frameType,
    };
  // Bun's JSON.parse is iterative, so a 500k-deep document parses fine and
  // only explodes later when something re-serializes it (unknown keys are
  // RETAINED by looseObject, so depth survives the boundary).
  if (exceedsDepth(json, MAX_JSON_DEPTH)) {
    return { ok: false, error: `Frame nesting exceeds ${MAX_JSON_DEPTH} levels`, ...frameType };
  }
  const parsed = clientMessageSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    // The path can contain client-supplied record keys — truncate so an
    // oversized key can't be amplified back into the error frame.
    const where = first ? (first.path.join(".") || "(root)").slice(0, 120) : "";
    return {
      ok: false,
      error: `Invalid frame${first ? `: ${where} ${first.message}` : ""}`,
      ...frameType,
    };
  }
  return { ok: true, message: parsed.data as ClientMessage };
}

// ============================================================
// Server → client frames (W1)
//
// The other direction, added because "the server is the trusted peer" stops
// being the whole story the moment a second client exists, and because a
// client that CASTS its inbound frames cannot tell a protocol drift from a
// bug in its own rendering. The receiving policy is deliberately softer than
// the server's: a frame that fails validation is DROPPED and reported, never
// thrown, because the protocol is additive by contract and a client that
// hard-fails an unrecognised frame turns every additive server change into a
// breaking one.
//
// Same rules as above otherwise: `looseObject` so a newer peer's optional
// fields survive the boundary. `satisfies` checks assignability here; the
// compile-time equality test guards exact, recursive parity.
// ============================================================

/**
 * Cap on one server→client frame.
 *
 * Sized from the server's own history chunker (400 KB per chunk) with room
 * for the envelope and a large single tool result, NOT from the client frame
 * cap — the two directions carry different things. A `session_history` replay
 * is split precisely so no single frame approaches this.
 */
export const MAX_SERVER_FRAME_BYTES = 2_000_000;

// A discriminated union upstream, so it must be one here too: a flat object
// with three optional fields would accept `{ kind: "tool" }` with no index.
const messagePartSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("thinking"), text: z.string() }),
  z.looseObject({ kind: z.literal("text"), text: z.string() }),
  z.looseObject({ kind: z.literal("tool"), toolIndex: z.number() }),
]) satisfies z.ZodType<MessagePart>;

export const messageBlockSchema = z.looseObject({
  partIndex: z.number().int().min(0),
  start: z.number().int().min(0),
  end: z.number().int().min(0),
  block: BLOCK_SCHEMA,
  confidence: z.number().min(0).max(1),
}) satisfies z.ZodType<MessageBlock>;

const localAnswerSchema = z.looseObject({
  exchangeId: z.string().max(MAX_ID_CHARS),
  command: z.string().max(MAX_ID_CHARS),
  answer: z.unknown(),
}) satisfies z.ZodType<LocalAnswer>;

/**
 * A turn's provider failure (#575). Where it rides a frame it is caught to
 * `undefined` when unreadable: the frame is a turn's terminal, and dropping
 * it over an additive field would leave the turn hanging.
 */
export const turnFailureSchema = z.looseObject({
  errorClass: z.string().max(MAX_ID_CHARS),
  status: z.number().int().optional(),
  message: z.string(),
  authAction: z.enum(["relogin", "check_account", "check_config"]).optional().catch(undefined),
  attempts: z.number().int().min(1).optional().catch(undefined),
  resetsAt: z.number().int().min(0).optional().catch(undefined),
  budgetScope: z.enum(["turn", "session", "day"]).optional().catch(undefined),
}) satisfies z.ZodType<TurnFailure>;

const turnRetrySchema = z.looseObject({
  attempt: z.number().int().min(1),
  maxAttempts: z.number().int().min(1).optional(),
  delayMs: z.number().min(0).optional(),
  errorClass: z.string().max(MAX_ID_CHARS).optional(),
  status: z.number().int().optional(),
}) satisfies z.ZodType<TurnRetry>;

export const turnBudgetReceiptSchema = z.looseObject({
  listPriceCostUsd: z.number().finite().nonnegative().nullable(),
  listPriceIsEstimate: z.boolean().nullable().optional(),
  tokens: z.number().int().nonnegative().nullable(),
  observedAt: z.number().int().nonnegative(),
  coverage: z.enum([
    "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered",
    "Built-in inference and relayed brain CLI providers; Apify accounting is unavailable, so Apify spend is not counted; other provider and tool spend is not metered",
    "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered",
    "Built-in inference only; provider and tool spend is not metered",
  ]),
  scopes: z
    .array(
      z.looseObject({
        scope: z.enum(["turn", "session", "day"]),
        legacyRuns: z.number().int().nonnegative().optional(),
        costUsd: z.number().finite().nonnegative().nullable(),
        apifyUsd: z.number().finite().nonnegative().optional(),
        tokens: z.number().int().nonnegative().nullable(),
        unknownRuns: z.number().int().nonnegative(),
        warnUsd: z.number().finite().nonnegative(),
        blockUsd: z.number().finite().nonnegative(),
        blockTokens: z.number().int().nonnegative(),
        warnTokens: z.number().int().nonnegative().optional(),
        resetAt: z.number().int().nonnegative().optional(),
        warning: z.boolean(),
        blocked: z.boolean(),
      }),
    )
    .max(3),
}) satisfies z.ZodType<import("./protocol.js").TurnBudgetReceipt>;

const scopeAmount = z.number().finite().nonnegative();
export const turnScopeSummarySchema = z.looseObject({
  indexBytes: scopeAmount.nullable().optional(),
  indexLimitBytes: scopeAmount.optional(),
  policySource: z.enum(["policy", "default"]),
  limits: z.looseObject({
    files_changed: scopeAmount,
    minutes: scopeAmount,
    tool_calls: scopeAmount,
    turn_bytes: scopeAmount,
  }),
  hardTimeoutMs: scopeAmount,
  calls: scopeAmount,
  minutes: scopeAmount,
  changedPaths: scopeAmount.nullable(),
  observedBytes: scopeAmount.nullable(),
  coverage: z.enum(["observed_versions", "partial"]),
  observedAt: scopeAmount,
  receipts: z.array(
    z.looseObject({
      measurement: z.literal("unknown").optional(),
      result: z.literal("index_capacity").optional(),
      eventId: id,
      dimension: z.enum([
        "files_changed",
        "minutes",
        "tool_calls",
        "turn_bytes",
        "free_space_floor",
      ]),
      count: scopeAmount,
      cap: scopeAmount,
      overshoot: scopeAmount,
      newCap: scopeAmount.optional(),
      observedAt: scopeAmount,
      frozen: z.boolean(),
      state: z.enum(["paused", "continued", "stopped", "voice_stopped", "ended_before_answer"]),
      submissionId: id.optional(),
      reason: z.string().optional(),
    }),
  ),
}) satisfies z.ZodType<import("./protocol.js").TurnScopeSummary>;
export const turnJournalSummarySchema = z.looseObject({
  configurationCoverage: z.enum(["incomplete", "complete", "unknown"]).optional(),
  configurationCoverageSet: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  scope: turnScopeSummarySchema.optional(),
  state: z.enum(["recording", "complete", "partial", "expired", "unknown", "unrecorded"]),
  changedFiles: z.number().int().nonnegative().nullable(),
  steeringFiles: z.number().int().nonnegative().nullable(),
  keptFiles: z.number().int().nonnegative().nullable().optional(),
  costUsd: z.number().finite().nonnegative().nullable(),
  costIsEstimate: z.boolean().nullable(),
  profile: z.enum(["strict", "governed"]).nullable(),
  actor: z.enum(["interactive", "voice", "user"]).nullable(),
  kind: z.enum(["turn", "revert"]).optional(),
  sourceTurnId: id.optional(),
  model: z.string().max(200).nullable(),
  policyHash: z.string().max(200).nullable(),
  sharedAttribution: z.boolean(),
  observedAt: z.number().int().nonnegative().nullable(),
  budget: turnBudgetReceiptSchema.optional().catch(undefined),
}) satisfies z.ZodType<import("./protocol.js").TurnJournalSummary>;

const runtimeNoticeSchema = z.looseObject({
  cause: z.enum(["aborted", "unspecified"]),
  message: z.string().max(4_000),
}) satisfies z.ZodType<import("./protocol.js").RuntimeNotice>;

const historyMessageSchema = z.looseObject({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  thinking: z.string().optional(),
  toolCalls: z.array(
    z.looseObject({
      policyChange: POLICY_CHANGE_REVIEW_SCHEMA.optional(),
      id: z.string(),
      name: z.string(),
      input: z.record(z.string(), z.unknown()),
      output: z.string().optional(),
      isError: z.boolean().optional(),
    }),
  ),
  parts: z.array(messagePartSchema).optional(),
  attachmentCount: z.number().optional(),
  files: z.array(sharedFileMetaSchema).max(10).optional(),
  attachmentFiles: z.array(attachmentFileSchema).max(10).optional().catch(undefined),
  blocks: z.array(messageBlockSchema).optional(),
  source: optionalMessageSource,
  // A replayed answer this build cannot read is dropped, not the history.
  thinkingLevel: thinkingLevelSchema.optional().catch(undefined),
  effectiveThinkingLevel: thinkingLevelSchema.optional().catch(undefined),
  localAnswer: localAnswerSchema.optional().catch(undefined),
  failure: turnFailureSchema.optional().catch(undefined),
  runtimeNotice: runtimeNoticeSchema.optional().catch(undefined),
  retryOfTurnId: id.optional().catch(undefined),
  turnId: id.optional().catch(undefined),
  journal: turnJournalSummarySchema.optional().catch(undefined),
}) satisfies z.ZodType<SessionHistoryMessage>;

/** Every session-scoped frame carries these, both optional on the wire. */
const sessionScoped = {
  sessionId: z.string().max(MAX_ID_CHARS).optional(),
  turnId: z.string().max(MAX_ID_CHARS).optional(),
};

const byteCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const sessionDraftLimitsSchema = z.looseObject({
  maxTextBytes: byteCount,
  maxDraftBytes: byteCount,
  maxDrafts: byteCount,
  maxTotalBytes: byteCount,
  maxDraftFiles: byteCount.optional(),
  maxDraftFileBytes: byteCount.optional(),
  maxDraftFilesBytes: byteCount.optional(),
  maxOutgoingSnapshots: byteCount.optional(),
}) satisfies z.ZodType<SessionDraftLimits>;

export const attachmentLimitsSchema = z.looseObject({
  maxFiles: byteCount,
  maxFileBytes: byteCount,
  maxTotalBytes: byteCount,
  poolBytes: byteCount,
}) satisfies z.ZodType<import("./protocol.js").AttachmentLimits>;

export const serverHelloSchema = z.looseObject({
  safetyCapabilities: safetyCapabilitiesSchema.optional().catch(undefined),
  type: z.literal("server_hello"),
  conversationProfile: z
    .lazy(() => conversationProfileSchema)
    .optional()
    .catch(undefined),
  // A malformed live-service roster is dropped rather than costing the whole hello (#3616).
  conversationProfiles: z
    .lazy(() => conversationProfilesSchema)
    .optional()
    .catch(undefined),
  liveDefault: z
    .lazy(() => liveDefaultSchema)
    .optional()
    .catch(undefined),
  // A malformed persona status is dropped rather than costing the whole hello.
  livePersona: z
    .lazy(() => livePersonaStatusSchema)
    .optional()
    .catch(undefined),
  protocolRev: z.number(),
  principalKey: z.string().max(MAX_ID_CHARS).optional(),
  capabilities: z.record(z.string(), z.boolean()).optional(),
  // A malformed bound is dropped rather than costing the whole hello.
  sessionDraftLimits: sessionDraftLimitsSchema.optional().catch(undefined),
  attachmentLimits: attachmentLimitsSchema.optional().catch(undefined),
}) satisfies z.ZodType<ServerHello>;

// --- Session draft HTTP responses (#979) ---
// For clients validating what `/api/drafts` returns; unknown keys pass.

const nullableId = id.nullable();

export const draftSummarySchema = z.looseObject({
  draftId: id,
  sessionId: nullableId,
  revision: revisionSchema,
  updatedAt: byteCount,
  preview: z.string().max(DRAFT_PREVIEW_CHARS),
  attachmentCount: z.number().int().nonnegative().max(MAX_IMAGES_PER_MESSAGE),
  fileCount: z.number().int().nonnegative().max(10).optional(),
}) satisfies z.ZodType<DraftSummary>;

export const draftListResponseSchema = z.looseObject({
  drafts: z.array(draftSummarySchema).max(SESSION_DRAFT_LIMITS.maxDrafts),
}) satisfies z.ZodType<DraftListResponse>;

export const draftAttachmentSchema = z.looseObject({
  attachmentId: id,
  mime: z.enum(ALLOWED_IMAGE_MEDIA_TYPES),
  bytes: z
    .string()
    .min(1)
    .max(MAX_IMAGE_BASE64_CHARS)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  name: z.string().max(255).nullable(),
}) satisfies z.ZodType<DraftAttachment>;

export const draftSchema = z.looseObject({
  draftId: id,
  sessionId: nullableId,
  revision: revisionSchema,
  updatedAt: byteCount,
  text: z.string(),
  attachments: z.array(draftAttachmentSchema).max(MAX_IMAGES_PER_MESSAGE),
  files: z.array(attachmentFileSchema).max(10).optional(),
  outgoing: z
    .looseObject({
      requestId: id,
      text: z.string(),
      fileIds: z.array(z.string().regex(/^[a-f0-9-]{36}$/)).max(10),
      state: z.enum(["held", "dispatched"]),
    })
    .nullable()
    .optional(),
  snapshots: z
    .array(
      z.looseObject({
        snapshotId: id,
        requestId: id,
        text: z.string(),
        fileIds: z.array(z.string().regex(/^[a-f0-9-]{36}$/)).max(10),
        state: z.enum(["held", "returned", "dispatched"]),
        createdAt: byteCount,
      }),
    )
    .max(SESSION_DRAFT_LIMITS.maxOutgoingSnapshots ?? 10)
    .optional(),
}) satisfies z.ZodType<Draft>;

export const draftSaveResponseSchema = z.looseObject({
  revision: revisionSchema,
  updatedAt: byteCount,
}) satisfies z.ZodType<DraftSaveResponse>;

// --- Session recovery HTTP response (#964) ---

const hostTime = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const sessionRecoverySchema = z
  .looseObject({
    sessionId: id,
    backendId: nullableId,
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    latest: z.looseObject({
      requestId: nullableId,
      turnId: nullableId,
      state: z.enum(["queued", "running", "terminal", "unknown"]),
      outcome: z
        .enum(["success", "error", "timeout", "cancelled", "denied", "interrupted"])
        .nullable(),
      startedAt: hostTime.nullable(),
      endedAt: hostTime.nullable(),
    }),
    pending: z.array(
      z.looseObject({
        kind: z.enum(["approval", "ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"]),
        requestId: id,
        turnId: id,
      }),
    ),
  })
  .refine(
    // An outcome is a terminal fact; anything else carrying one is contradictory.
    (value) =>
      (value.latest.state === "terminal") === (value.latest.outcome !== null) &&
      (value.latest.state === "terminal" || value.latest.endedAt === null),
    "latest.outcome and latest.endedAt belong to a terminal state only",
  ) satisfies z.ZodType<SessionRecovery>;

/**
 * Classify one `GET /api/sessions/:id/recovery` answer as D52 §6 maps it.
 * `body` is the parsed JSON, or undefined when there was none. A transport
 * failure never reaches here: the caller reports it as `host_unreachable`.
 */
export function classifySessionRecoveryResponse(
  status: number,
  body: unknown,
): SessionRecoveryResult {
  if (status === 200) {
    const parsed = sessionRecoverySchema.safeParse(body);
    return parsed.success
      ? { ok: true, recovery: parsed.data }
      : { ok: false, reason: "host_unreachable" };
  }
  if (status === 401 || status === 403) return { ok: false, reason: "unauthorized" };
  if (status === 404) {
    const code = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
    return { ok: false, reason: code === SESSION_NOT_FOUND ? "session_not_found" : "host_too_old" };
  }
  return { ok: false, reason: "host_unreachable" };
}

export const serverTextDeltaSchema = z.looseObject({
  type: z.literal("text_delta"),
  text: z.string(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerTextDelta>;

export const serverThinkingDeltaSchema = z.looseObject({
  type: z.literal("thinking_delta"),
  text: z.string(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerThinkingDelta>;

export const serverToolUseStartSchema = z.looseObject({
  type: z.literal("tool_use_start"),
  toolUseId: z.string().max(MAX_ID_CHARS),
  toolName: z.string(),
  parentToolUseId: z.string().max(MAX_ID_CHARS).optional(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerToolUseStart>;

export const serverToolInputDeltaSchema = z.looseObject({
  type: z.literal("tool_input_delta"),
  toolUseId: z.string().max(MAX_ID_CHARS),
  partialJson: z.string(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerToolInputDelta>;

export const serverToolUseCompleteSchema = z.looseObject({
  type: z.literal("tool_use_complete"),
  toolUseId: z.string().max(MAX_ID_CHARS),
  toolName: z.string(),
  parentToolUseId: z.string().max(MAX_ID_CHARS).optional(),
  input: z.record(z.string(), z.unknown()),
  ...sessionScoped,
}) satisfies z.ZodType<ServerToolUseComplete>;

export const serverToolResultSchema = z.looseObject({
  policyChange: POLICY_CHANGE_REVIEW_SCHEMA.optional(),
  type: z.literal("tool_result"),
  toolUseId: z.string().max(MAX_ID_CHARS),
  output: z.string(),
  isError: z.boolean(),
  // Display-only (#4565): an unreadable cause drops, the result stays.
  hostStop: z.enum(HOST_STOP_CAUSES).optional().catch(undefined),
  ...sessionScoped,
}) satisfies z.ZodType<ServerToolResult>;

/**
 * Display-only facts on an approval (#4154). A fact that fails this shape is
 * dropped, never the card: unknown display reads as the neutral state, and
 * the approval itself is unaffected.
 */
export const approvalDisplaySchema = z.looseObject({
  github: z
    .looseObject({
      poster: z
        .looseObject({
          login: z.string().regex(/^[A-Za-z0-9-]{1,39}(?:\[bot\])?$/),
          is_bot: z.boolean(),
        })
        .nullable()
        .catch(null),
      target: z
        .looseObject({
          kind: z.enum(["issue", "pull_request"]),
          html_url: z.string().max(2048).nullable(),
        })
        .nullable()
        .catch(null),
    })
    .optional()
    .catch(undefined),
}) satisfies z.ZodType<ApprovalDisplay>;

export const serverToolApprovalRequestSchema = z
  .looseObject({
    type: z.literal("tool_approval_request"),
    toolUseId: z.string().max(MAX_ID_CHARS),
    sourceToolUseId: z.string().min(1).max(MAX_ID_CHARS).optional().catch(undefined),
    toolName: z.string(),
    input: z.record(z.string(), z.unknown()),
    description: z.string().optional(),
    kind: z.enum(["tool", "command", "policy", "actor", "google"]).optional(),
    rememberable: z.boolean().optional(),
    display: approvalDisplaySchema.optional().catch(undefined),
    revision: z.string().max(MAX_ID_CHARS).optional().catch(undefined),
    origin: z.string().max(512).optional().catch(undefined),
    network: networkApprovalOfferSchema.optional().catch(undefined),
    ...sessionScoped,
  })
  .refine(
    (value) =>
      value.kind !== "google" ||
      GOOGLE_PERMISSION_INPUT_SCHEMA.safeParse(value.input).success !==
        GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(value.input).success,
    "Invalid Google approval payload",
  ) satisfies z.ZodType<ServerToolApprovalRequest>;

/**
 * The part of a `google` approval request a client keeps when its `input`
 * parses as none of the read, training warning (#5127) or mail schemas
 * (#5478). The request's own fields keep their frame bounds; every other
 * field is ignored. An input that parses as any of those shapes is never
 * kept: such a frame is readable, or broken in a way a refusal-only card must
 * not paper over.
 */
const unreadableGoogleApprovalSchema = z
  .looseObject({
    type: z.literal("tool_approval_request"),
    kind: z.literal("google"),
    toolUseId: z.string().min(1).max(MAX_ID_CHARS),
    toolName: z.string(),
    input: z.record(z.string(), z.unknown()),
    revision: z.string().max(MAX_ID_CHARS).optional().catch(undefined),
    ...sessionScoped,
  })
  .refine(
    (value) =>
      !GOOGLE_PERMISSION_INPUT_SCHEMA.safeParse(value.input).success &&
      !GOOGLE_MAIL_APPROVAL_SCHEMA.safeParse(value.input).success,
  );

export const serverGoogleReadAnsweredSchema = z.looseObject({
  type: z.literal("google_read_answered"),
  answer: GOOGLE_READ_ANSWERED_SCHEMA,
  ...sessionScoped,
}) satisfies z.ZodType<ServerGoogleReadAnswered>;

const modelUsageSchema = z.looseObject({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  cacheReadTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  costUsd: z.number().optional(),
}) satisfies z.ZodType<ModelUsage>;

const turnUsageSchema = modelUsageSchema.extend({
  perModel: z.record(z.string(), modelUsageSchema).optional(),
}) satisfies z.ZodType<TurnUsage>;

export const stateRoomObservationSchema = z.looseObject({
  usedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  allowanceBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  observedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
}) satisfies z.ZodType<StateRoomObservation>;

export const serverResultSchema = z.looseObject({
  type: z.literal("result"),
  sessionId: z.string().max(MAX_ID_CHARS),
  outcome: z.enum(["success", "error", "cancelled"]).optional(),
  // Absent means "unknown", 0 means "actually free" — so this must stay
  // optional rather than defaulting.
  costUsd: z.number().optional(),
  durationMs: z.number(),
  numTurns: z.number(),
  isError: z.boolean(),
  usage: turnUsageSchema.optional(),
  outcomeDetail: z.string().max(200).optional(),
  failure: turnFailureSchema.optional().catch(undefined),
  retryOfTurnId: id.optional().catch(undefined),
  stateRoom: stateRoomObservationSchema.optional().catch(undefined),
}) satisfies z.ZodType<ServerResultMessage>;

export const serverErrorSchema = z.looseObject({
  historyOwnerId: id.optional(),
  type: z.literal("error"),
  code: z.string(),
  message: z.string(),
  requestId: id.optional(),
  failure: turnFailureSchema.optional().catch(undefined),
  ...sessionScoped,
}) satisfies z.ZodType<ServerError>;

export const serverStatusSchema = z.looseObject({
  hostTurnComplete: z.literal(true).optional(),
  type: z.literal("status"),
  status: z.enum(["thinking", "tool_executing", "idle", "cancelled", "queued"]),
  detail: z.string().optional(),
  retry: turnRetrySchema.optional().catch(undefined),
  activeSessionId: z.string().max(MAX_ID_CHARS).optional(),
  requestId: id.optional(),
  thinkingLevel: thinkingLevelSchema.optional().catch(undefined),
  effectiveThinkingLevel: thinkingLevelSchema.optional().catch(undefined),
  ...sessionScoped,
}) satisfies z.ZodType<ServerStatus>;

export const sessionWorkerProfileSchema = z.object({
  preference: z.enum(["governed", "strict"]),
  policyProfile: z.enum(["governed", "strict"]),
  policyHash: z.string().nullable(),
  draftPreferenceStored: z.boolean().optional(),
  actualProfile: z.enum(["governed", "strict"]).optional(),
  origin: z.enum(["interactive", "voice"]),
  limits: z.array(z.object({ name: z.string(), value: z.string(), onHit: z.string().optional() })),
}) satisfies z.ZodType<import("./protocol.js").SessionWorkerProfile>;

export const serverSessionInfoSchema = z.looseObject({
  type: z.literal("session_info"),
  workerProfile: sessionWorkerProfileSchema.optional(),
  sessionId: z.string().max(MAX_ID_CHARS),
  isNew: z.boolean(),
  providerId: z.string().max(MAX_ID_CHARS).optional(),
  backendId: z.string().max(MAX_ID_CHARS).optional(),
  draftId: z.string().max(MAX_ID_CHARS).optional(),
  requestId: id.optional(),
  thinkingLevel: thinkingLevelSchema.optional().catch(undefined),
  effectiveThinkingLevel: thinkingLevelSchema.optional().catch(undefined),
}) satisfies z.ZodType<ServerSessionInfo>;

export const serverSessionHistorySchema = z.looseObject({
  type: z.literal("session_history"),
  messages: z.array(historyMessageSchema),
  append: z.boolean().optional(),
  stateRoom: stateRoomObservationSchema.optional().catch(undefined),
  ...sessionScoped,
}) satisfies z.ZodType<ServerSessionHistory>;

export const serverAskUserRequestSchema = z.looseObject({
  type: z.literal("ask_user_request"),
  requestId: z.string().max(MAX_ID_CHARS),
  questions: z.array(
    z.looseObject({
      question: z.string(),
      header: z.string(),
      multiSelect: z.boolean(),
      options: z.array(
        z.looseObject({
          label: z.string(),
          description: z.string(),
          preview: z.string().optional(),
        }),
      ),
    }),
  ),
  ...sessionScoped,
}) satisfies z.ZodType<ServerAskUserRequest>;

export const serverAskUserListRequestSchema = z.looseObject({
  type: z.literal("ask_user_list_request"),
  requestId: z.string().max(MAX_ID_CHARS),
  prompt: z.string(),
  scale: z.array(z.looseObject({ label: z.string(), description: z.string().optional() })),
  items: z.array(
    z.looseObject({
      id: z.string(),
      label: z.string(),
      detail: z.string().optional(),
      link: z.string().optional(),
    }),
  ),
  allowSkip: z.boolean(),
  notes: z.boolean(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerAskUserListRequest>;

export const serverAskUserFormRequestSchema = z.looseObject({
  type: z.literal("ask_user_form_request"),
  requestId: id,
  prompt: ASK_USER_FORM_INPUT_SCHEMA.shape.prompt,
  // Validate the known shape while preserving every nested additive field.
  nodes: z.custom<AskUserFormNode[]>(
    (value) => ASK_USER_FORM_INPUT_SCHEMA.shape.nodes.safeParse(value).success,
  ),
  ...sessionScoped,
}) satisfies z.ZodType<ServerAskUserFormRequest>;

export const serverAskUserRankRequestSchema = z.looseObject({
  type: z.literal("ask_user_rank_request"),
  requestId: id,
  prompt: z.string().min(1).max(300),
  items: z
    .array(
      z.looseObject({
        id: z.string().min(1).max(64),
        label: z.string().min(1).max(200),
        detail: z.string().max(200).optional(),
        link: z.string().max(2000).optional(),
      }),
    )
    .min(2)
    .max(15),
  cutoff: z.number().int().min(1).max(15).optional(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerAskUserRankRequest>;

export const serverLocationRequestSchema = z.looseObject({
  type: z.literal("location_request"),
  requestId: z.string().max(MAX_ID_CHARS),
  options: z
    .looseObject({
      enableHighAccuracy: z.boolean().optional(),
      timeoutMs: z.number().optional(),
      maximumAgeMs: z.number().optional(),
    })
    .optional(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerLocationRequest>;

export const serverMaskRequestSchema = z.looseObject({
  type: z.literal("mask_request"),
  requestId: z.string().max(MAX_ID_CHARS),
  imagePath: z.string(),
  instruction: z.string().optional(),
  ...sessionScoped,
}) satisfies z.ZodType<ServerMaskRequest>;

const aliasScan = z.object({
  scans: z.number().int().nonnegative(),
  entries: z.number().int().nonnegative(),
});
const queueAhead = z.object({
  count: z.number().int().nonnegative(),
  kinds: z
    .array(
      z.enum(["begin", "finish", "tool", "periodic", "scope", "refresh", "worktree", "memory"]),
    )
    .max(8),
});
const hostLoadSample = z.object({
  load1: z.number().nonnegative().optional(),
  cpuCount: z.number().int().positive().optional(),
});

export const serverMarkupRequestSchema = z.looseObject({
  type: z.literal("markup_request"),
  requestId: z.string().max(MAX_ID_CHARS),
  imagePath: z.string(),
  instruction: z.string().optional(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  maxBytes: z.number().int().positive(),
  uploadPath: z.string().max(1024),
  sourcePath: z.string().max(1024),
  ...sessionScoped,
}) satisfies z.ZodType<ServerMarkupRequest>;

const activitySpanSchema = z.looseObject({
  spanId: id,
  runId: id,
  parentSpanId: id.optional(),
  name: z.string(),
  toolName: z.string().optional(),
  kind: z.enum(["turn", "tool", "subagent", "cron"]),
  origin: z.enum(["session", "cron", "autonomous", "compute"]),
  sessionId: id.optional(),
  jobName: z.string().optional(),
  principalId: id.optional(),
  startedAt: z.number(),
  waitUntil: z.number().optional(),
  endedAt: z.number().optional(),
  outcome: z.enum(["success", "error", "timeout", "cancelled", "denied", "interrupted"]).optional(),
  outcomeReason: z.string().optional(),
  usage: modelUsageSchema.extend({ model: z.string().optional() }).optional(),
  subagent: z
    .looseObject({
      type: z.string().optional(),
      description: z.string().optional(),
      summary: z.string().optional(),
      totalTokens: z.number().optional(),
    })
    .optional(),
  attrs: z.record(z.string(), z.unknown()).optional(),
}) satisfies z.ZodType<ActivitySpan>;

const activitySpanEventSchema = z.looseObject({
  spanId: id,
  eventIndex: z.number(),
  ts: z.number(),
  eventType: z.string(),
  payload: z.unknown().optional(),
  truncated: z.boolean().optional(),
}) satisfies z.ZodType<ActivitySpanEvent>;

export const activityBackendMcpInitSchema = z
  .array(
    z
      .object({
        name: z.string().max(48),
        status: z.enum(["connected", "failed", "needs-auth", "pending", "disabled", "other"]),
        source: z.enum([
          "sdk",
          "plugin",
          "user",
          "project",
          "local",
          "dynamic",
          "managed",
          "enterprise",
          "claudeai",
          "agent",
          "other",
        ]),
      })
      .refine((entry) => isMcpTimingServerName(entry.name, entry.source)),
  )
  .max(8);

const activityTurnLifecycleSchema = z.looseObject({
  stoppedTime: z
    .object({
      totalMs: z.number().nonnegative(),
      intervals: z.number().int().nonnegative(),
      sharedHolds: z.number().int().nonnegative(),
      openHolds: z.number().int().nonnegative(),
      inferenceMs: z.number().nonnegative(),
      noInferenceMs: z.number().nonnegative(),
      unknownMs: z.number().nonnegative(),
    })
    .optional(),
  admissionLoad: z
    .object({
      atDequeue: hostLoadSample.optional(),
      atBackendStart: hostLoadSample.optional(),
      eventLoopMaxMs: z.number().nonnegative().optional(),
      eventLoopP99Ms: z.number().nonnegative().optional(),
    })
    .optional(),
  holds: z
    .array(
      z.looseObject({
        holdId: id,
        cause: z.enum(["begin", "finish", "tool", "periodic", "scope"]),
        causeTurnId: id.nullable(),
        toolUseId: id.optional(),
        requestedAt: z.number(),
        stoppedAt: z.number().nullable(),
        resumedAt: z.number().nullable(),
        changedPaths: z.number().nonnegative().nullable(),
        otherTurnsStopped: z.number().nonnegative(),
        inferenceInFlight: z.boolean().nullable(),
      }),
    )
    .optional(),
  packageVersion: z.string().optional(),
  buildRevision: z
    .string()
    .regex(/^[A-Za-z0-9._+-]{1,64}$/)
    .optional(),
  runtimeVersion: z.string().optional(),
  recorderSettledAt: z.number().nullable().optional(),
  idleEmittedAt: z.number().nullable().optional(),
  clientTiming: z.looseObject(clientTurnTimingSchema.shape).optional(),
  clientTimingUnavailable: z.literal("invalid_receipt").optional(),
  hostEvents: z.array(
    z.looseObject({
      principalId: id,
      kind: z.enum(["turn_cancelled", "ask_user_cancelled", "principal_revoked", "follow_up"]),
      observedAt: z.number(),
    }),
  ),
  skippedPhases: z.array(z.enum(["governed", "budget", "journal"])),
  lifecycleId: id,
  turnId: id,
  sessionId: id.nullable(),
  backendRunId: id.nullable(),
  acceptedAt: z.number(),
  queuedAt: z.number().optional(),
  dequeuedAt: z.number().nullable(),
  governedStartedAt: z.number().nullable(),
  governedAcquiredAt: z.number().nullable(),
  budgetStartedAt: z.number().nullable(),
  budgetAdmittedAt: z.number().nullable(),
  journalStartedAt: z.number().nullable(),
  journalBeganAt: z.number().nullable(),
  backendInvokedAt: z.number().nullable(),
  firstRelayRequestAt: z.number().nullable().optional(),
  backendEvidenceOmitted: z.number().int().nonnegative().optional(),
  backendMcpInit: activityBackendMcpInitSchema.optional(),
  backendMissingEvidence: z.array(z.string()).optional(),
  firstFrameAt: z.number().nullable(),
  failureObservedAt: z.number().nullable(),
  endedAt: z.number().nullable(),
  totalElapsedMs: z.number().nullable(),
  timeToFirstFrameMs: z.number().nullable(),
  queueWaitMs: z.number().nullable(),
  governedAdmissionMs: z.number().nullable(),
  budgetAdmissionMs: z.number().nullable(),
  journalBeginMs: z.number().nullable(),
  backendStartupMs: z.number().nullable(),
  subPhases: z
    .array(
      z.looseObject({
        queueAhead: queueAhead.optional(),
        aliasScan: aliasScan.optional(),
        phase: z.enum(["governed", "journal"]),
        name: z.string(),
        startedAt: z.number(),
        endedAt: z.number().nullable(),
        elapsedMs: z.number().nullable(),
      }),
    )
    .optional(),
  openSubPhases: z
    .array(
      z.looseObject({
        aliasScan: aliasScan.optional(),
        queueAhead: queueAhead.optional(),
        phase: z.string(),
        name: z.string(),
        startedAt: z.number(),
        endedAt: z.number().nullable(),
        elapsedMs: z.number().nullable(),
        pending: z.boolean().optional(),
        indexSettle: z
          .object({
            queuedPaths: z.number().int().nonnegative(),
            updates: z.number().int().nonnegative(),
            firstAlreadyRunning: z.boolean(),
            updateMs: z.number().nonnegative(),
            lastOutcome: z.enum(["complete", "failed", "index_capacity", "cancelled"]).nullable(),
          })
          .optional(),
        timeBase: z.literal("worker").optional(),
        workerElapsedMs: z.number().nonnegative().optional(),
      }),
    )
    .optional(),
  outcome: z.enum(["success", "error", "timeout", "cancelled", "denied", "interrupted"]).nullable(),
  reason: z.string().nullable(),
});

export const serverActivitySnapshotSchema = z.looseObject({
  type: z.literal("activity_snapshot"),
  lifecycles: z.array(activityTurnLifecycleSchema).optional(),
  view: activityView,
  sessionId: id.optional(),
  runId: id.optional(),
  spans: z.array(activitySpanSchema),
  events: z.array(activitySpanEventSchema),
  highWaterSeq: z.record(z.string(), z.number()),
  append: z.boolean().optional(),
}) satisfies z.ZodType<ServerActivitySnapshot>;

export const serverActivityDeltaSchema = z.looseObject({
  type: z.literal("activity_delta"),
  lifecycle: activityTurnLifecycleSchema.optional(),
  runId: id,
  seq: z.number(),
  span: activitySpanSchema.optional(),
  event: activitySpanEventSchema.optional(),
}) satisfies z.ZodType<ServerActivityDelta>;

export const serverMessageBlocksSchema = z.looseObject({
  type: z.literal("message_blocks"),
  sessionId: z.string().max(MAX_ID_CHARS),
  blocks: z.array(messageBlockSchema),
  turnId: z.string().max(MAX_ID_CHARS).optional(),
}) satisfies z.ZodType<ServerMessageBlocks>;

export const serverMessageLinksSchema = z.looseObject({
  type: z.literal("message_links"),
  sessionId: z.string().max(MAX_ID_CHARS),
  links: z.array(z.looseObject({ from: z.string(), to: z.string() })),
  turnId: z.string().max(MAX_ID_CHARS).optional(),
}) satisfies z.ZodType<ServerMessageLinks>;

export const serverLocalExchangeResultSchema = z.looseObject({
  type: z.literal("local_exchange_result"),
  sessionId: z.string().max(MAX_ID_CHARS),
  exchangeId: z.string().max(MAX_ID_CHARS),
  saved: z.boolean(),
  reason: z.string().optional(),
  turnId: z.string().max(MAX_ID_CHARS).optional(),
}) satisfies z.ZodType<ServerLocalExchangeResult>;

export const serverRetryReceiptSchema = z.looseObject({
  type: z.literal("retry_receipt"),
  ...sessionScoped,
  sessionId: id,
  requestId: id,
  state: z.enum(["accepted", "refused", "unknown"]),
  message: z.string().optional(),
  text: z.string().optional(),
  files: z.array(sharedFileMetaSchema).max(SHARE_MAX_FILES).optional(),
  attachmentCount: z.number().int().min(0).optional(),
  source: optionalMessageSource,
  thinkingLevel: thinkingLevelSchema.optional().catch(undefined),
}) satisfies z.ZodType<ServerRetryReceipt>;

export const serverHandoffDraftSchema = z.looseObject({
  type: z.literal("handoff_draft"),
  handoffId: id,
  state: z.enum(["ready", "failed", "cancelled"]),
  text: z.string().max(HANDOFF_MAX_CHARS).optional(),
  message: z.string().optional(),
  runId: id.optional(),
  costUsd: z.number().min(0).optional(),
}) satisfies z.ZodType<ServerHandoffDraft>;

export const serverHandoffReceiptSchema = z.looseObject({
  type: z.literal("handoff_receipt"),
  handoffId: id,
  state: z.enum(["created", "pending", "none"]),
  sessionId: id.optional(),
}) satisfies z.ZodType<ServerHandoffReceipt>;
export const serverAskAnswerReceiptSchema = z.looseObject({
  type: z.literal("ask_answer_receipt"),
  ...sessionScoped,
  requestId: id,
  submissionId: id,
  state: z.enum(["accepted", "pending", "closed"]),
  // An unknown future reason must not drop the receipt: it still says closed.
  reason: z
    .enum(["ended", "cancelled", "answered_elsewhere", "not_recognized", "refused"])
    .optional()
    .catch(undefined),
}) satisfies z.ZodType<ServerAskAnswerReceipt>;

export const serverPongSchema = z.looseObject({
  type: z.literal("pong"),
  probeId: id,
}) satisfies z.ZodType<ServerPong>;

// Durable server projections preserve additive fields; they are display data,
// never fed to effect application without the strict submission validators.
const wireOperationSchema = inboxOperationSchema
  .loose()
  .extend({ input: z.record(z.string(), z.unknown()) });
const wireWorkPayloadSchema = inboxWorkPayloadSchema
  .loose()
  .extend({ operation: wireOperationSchema.optional() });
const wireEffectSchema = z.discriminatedUnion("kind", [
  enqueueEffectSchema.loose().extend({ payload: wireWorkPayloadSchema }),
  hygieneEffectSchema.loose(),
  cancelBlockedEffectSchema.loose(),
  snoozeEffectSchema.loose(),
  dismissEffectSchema.loose(),
  writePolicyEffectSchema.loose().extend({ policy: writePolicyEffectSchema.shape.policy.loose() }),
  openSessionEffectSchema.loose().extend({ seed: openSessionEffectSchema.shape.seed.loose() }),
]);
export const inboxThreadSchema = z.looseObject({
  id,
  trustClass: z.enum(["trusted", "untrusted"]),
  source: z.enum(["share", "cli"]),
  status: z.enum(["open", "closed"]),
  stateMd: z
    .string()
    .refine((text) => utf8ByteLength(text) <= 4096, "Projection exceeds 4096 bytes"),
  stakes: z.number().int().min(0).max(3),
  deadline: inboxTime.optional(),
  createdAt: inboxTime,
  lastSeenAt: inboxTime,
}) satisfies z.ZodType<InboxThread>;
export const inboxItemBaseSchema = z.looseObject({
  id,
  threadId: id,
  dedupKey: id,
  createdAt: inboxTime,
  updatedAt: inboxTime,
  expiresAt: inboxTime,
  waitUntil: inboxTime.optional(),
  version: z.number().int().min(1),
  runId: id.optional(),
}) satisfies z.ZodType<InboxItemBase>;
const queueItemSchema = inboxItemBaseSchema.extend({
  queue: z.literal("queue"),
  status: inboxQueueStatusSchema,
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  claimedAt: inboxTime.optional(),
  leaseUntil: inboxTime.optional(),
  blockedByItemId: id.optional(),
});
export const inboxQueueItemSchema = z.discriminatedUnion("type", [
  queueItemSchema.extend({ type: z.literal("triage"), payload: z.looseObject({ stagingId: id }) }),
  queueItemSchema.extend({ type: z.literal("execute"), payload: wireWorkPayloadSchema }),
  queueItemSchema.extend({
    type: z.literal("cleanup_pending"),
    payload: z.looseObject({ stagingId: id }),
  }),
]) satisfies z.ZodType<InboxQueueItem>;
const wireOptionSchema = inboxOptionSchema.loose().extend({ effect: wireEffectSchema });
export const inboxActionItemSchema = inboxItemBaseSchema
  .extend({
    queue: z.literal("actions"),
    type: z.enum(["approve", "choose", "fyi"]),
    status: inboxActionStatusSchema,
    payload: z.looseObject({ title: inboxText, detail: z.string().max(MAX_PROMPT_CHARS) }),
    options: z.array(wireOptionSchema),
    hygiene: hygieneActionSchema.optional(),
  })
  .refine(
    (item) => item.type !== "fyi" || item.options.length === 0,
    "FYIs cannot offer resolution options",
  ) satisfies z.ZodType<InboxActionItem>;
export const hygieneReviewReadSchema = z.strictObject({
  review: hygieneReviewStateSchema,
  action: inboxActionItemSchema.nullable(),
  privateDetailAccess: z.strictObject({ itemId: id }).optional(),
  mediaUndo: hygieneMediaReceiptSchema.optional(),
}) satisfies z.ZodType<HygieneReviewRead>;
const detailCount = z.number().int().min(0).nullable();
export const hygieneWorktreeDetailsReadSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("details"),
    details: z.strictObject({
      owner: z.strictObject({ label: z.string(), kind: z.enum(["agent", "device"]) }).nullable(),
      repository: z.string().nullable(),
      revision: z.string().nullable(),
      commit: z.string().nullable(),
      changedPaths: detailCount,
      sample: z.array(z.string()),
      unverifiedPaths: detailCount,
      assessedAt: z.number().int().nullable(),
    }),
  }),
  z.strictObject({ status: z.literal("changed") }),
  z.strictObject({ status: z.literal("gone") }),
]) satisfies z.ZodType<HygieneWorktreeDetailsRead>;
export const inboxItemSchema = z.discriminatedUnion("queue", [
  inboxQueueItemSchema,
  inboxActionItemSchema,
]) satisfies z.ZodType<InboxItem>;
const inboxChangeBaseSchema = z.looseObject({
  changeId: inboxSeq,
  threadId: id,
  seq: z.number().int().min(1),
});
export const inboxChangeSchema = z
  .discriminatedUnion("kind", [
    inboxChangeBaseSchema.extend({ kind: z.literal("upsert_thread"), thread: inboxThreadSchema }),
    inboxChangeBaseSchema.extend({
      kind: z.literal("upsert_item"),
      itemId: id,
      item: inboxItemSchema,
    }),
    inboxChangeBaseSchema.extend({ kind: z.literal("remove_item"), itemId: id }),
    inboxChangeBaseSchema.extend({ kind: z.literal("remove_thread") }),
  ])
  .refine(
    (change) =>
      change.kind === "upsert_thread"
        ? change.thread.id === change.threadId
        : change.kind === "upsert_item"
          ? change.item.id === change.itemId && change.item.threadId === change.threadId
          : true,
    "Change payload does not match its scope",
  ) satisfies z.ZodType<InboxChange>;
export const inboxSnapshotSchema = z.looseObject({
  type: z.literal("inbox_snapshot"),
  view: inboxViewSchema,
  threadId: id.optional(),
  threads: z.array(inboxThreadSchema),
  items: z.array(inboxItemSchema),
  highWaterSeq: z.record(z.string(), inboxSeq),
  cursor: inboxSeq,
  append: z.boolean().optional(),
}) satisfies z.ZodType<InboxSnapshot>;
export const inboxDeltaSchema = z.looseObject({
  type: z.literal("inbox_delta"),
  view: inboxViewSchema,
  change: inboxChangeSchema,
}) satisfies z.ZodType<InboxDelta>;

// --- Live conversation and tool resolution (additive, #957) ---

export const conversationEvidenceSchema = z.enum(["supported", "unsupported", "unproven"]);

export const conversationCapabilitiesSchema = z.looseObject({
  contextualTasks: conversationEvidenceSchema.optional(),
  nonblockingWork: conversationEvidenceSchema,
  manualEndpoint: conversationEvidenceSchema,
  finalTranscript: conversationEvidenceSchema,
  remoteOutputCancelAck: conversationEvidenceSchema,
  exactPermissionSpeech: conversationEvidenceSchema,
  echoIsolatedInput: conversationEvidenceSchema,
  outputWordAlignment: conversationEvidenceSchema,
}) satisfies z.ZodType<ConversationCapabilities>;

export const conversationDisclosureSchema = z.looseObject({
  voiceService: z.string().min(1).max(500),
  destinations: z.array(z.string().min(1).max(500)).min(1).max(16),
}) satisfies z.ZodType<ConversationDisclosure>;

export const conversationVoiceSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  label: z.string().min(1).max(64),
}) satisfies z.ZodType<ConversationVoice>;

export const conversationProfileSchema = z.object({
  providerId: id,
  capabilities: conversationCapabilitiesSchema,
  disclosure: conversationDisclosureSchema,
  // Persona support (#3617). A malformed value means "no voice control", never a refused profile.
  voices: z.array(conversationVoiceSchema).max(128).optional().catch(undefined),
  defaultVoice: z.string().min(1).max(64).optional().catch(undefined),
  personaInstructionBytes: z
    .number()
    .int()
    .min(1)
    .max(LIVE_PERSONA_LIMITS.maxInstructionBytes)
    .optional()
    .catch(undefined),
}) satisfies z.ZodType<ConversationProfile>;

/** Registered live services, in registration order (#3616). Ids are unique. */
export const conversationProfilesSchema = z
  .array(conversationProfileSchema)
  .max(64)
  .refine((profiles) => new Set(profiles.map((p) => p.providerId)).size === profiles.length, {
    message: "duplicate providerId",
  });

export const liveDefaultSchema = z.looseObject({
  saved: id.nullable(),
  savedUsable: z.boolean(),
  effective: id.nullable(),
  source: z.enum(["saved", "host", "only", "none"]),
}) satisfies z.ZodType<LiveDefault>;

/** Additive (#3616): the saved live-service default changed; same fields as hello. */
export const serverLiveSettingsSchema = z.looseObject({
  type: z.literal("live_settings"),
  liveDefault: liveDefaultSchema,
  conversationProfiles: conversationProfilesSchema,
}) satisfies z.ZodType<ServerLiveSettings>;

/** `GET`/`PUT /api/settings/voice` response (#3616). */
export const voiceLiveSettingsSchema = z.looseObject({
  defaultProvider: id.nullable(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}) satisfies z.ZodType<VoiceLiveSettings>;
const personaId = z
  .string()
  .regex(new RegExp(`^(?:[a-z0-9-]{1,${LIVE_PERSONA_LIMITS.maxIdChars}})$`));
const personaRevision = z.string().min(1).max(128);
const personaVoices = z
  .record(
    z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  )
  .refine((v) => Object.keys(v).length <= LIVE_PERSONA_LIMITS.maxVoices);

export const conversationPersonaRefSchema = z.object({
  id: personaId,
  revision: personaRevision,
  voice: z.literal("default").optional(),
}) satisfies z.ZodType<ConversationPersonaRef>;

export const livePersonaSummarySchema = z.looseObject({
  id: personaId,
  name: z.string().max(LIVE_PERSONA_LIMITS.maxNameChars * 2),
  voices: personaVoices,
  instructionBytes: z.number().int().min(0),
  revision: personaRevision,
  builtIn: z.literal(true).optional(),
  invalid: z
    .enum(["front_matter", "schema", "name", "voices", "too_long", "encoding", "over_count"])
    .optional(),
}) satisfies z.ZodType<LivePersonaSummary>;

export const livePersonaSchema = livePersonaSummarySchema.extend({
  instructions: z.string().max(LIVE_PERSONA_LIMITS.maxFileBytes),
}) satisfies z.ZodType<LivePersona>;

export const livePersonaListResponseSchema = z.looseObject({
  personas: z.array(livePersonaSummarySchema).max(256),
}) satisfies z.ZodType<LivePersonaListResponse>;

export const livePersonaProviderStatusSchema = z.looseObject({
  voice: z.string().min(1).max(64),
  voiceSource: z.enum(["persona", "default"]),
  staleVoice: z.string().max(64).optional(),
  maxInstructionBytes: z.number().int().min(0),
  overLimit: z.boolean(),
}) satisfies z.ZodType<LivePersonaProviderStatus>;

export const livePersonaStatusSchema = z.looseObject({
  selected: personaId,
  selectedMissing: z.boolean(),
  selectedInvalid: z.boolean(),
  persona: livePersonaSummarySchema,
  personaRef: z.object({ id: personaId, revision: personaRevision }),
  providers: z.record(id, livePersonaProviderStatusSchema),
}) satisfies z.ZodType<LivePersonaStatus>;

export const voiceSettingsResponseSchema = z.looseObject({
  defaultProvider: id.nullable(),
  revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  persona: z.object({ value: personaId, revision: z.number().int().min(0) }),
  livePersona: livePersonaStatusSchema,
}) satisfies z.ZodType<VoiceSettingsResponse>;

export const serverLivePersonaSchema = z.looseObject({
  type: z.literal("live_persona"),
  livePersona: livePersonaStatusSchema,
}) satisfies z.ZodType<ServerLivePersona>;

export const conversationAudioFormatSchema = z.looseObject({
  encoding: z.literal("pcm16"),
  sampleRate: conversationSampleRateSchema,
  channels: z.literal(1),
}) satisfies z.ZodType<ConversationAudioFormat>;

const conversationIntervalSchema = z
  .looseObject({ startMs: z.number().min(0), endMs: z.number().min(0) })
  .refine((i) => i.endMs >= i.startMs, {
    message: "endMs must not precede startMs",
  }) satisfies z.ZodType<ConversationInterval>;

const fragmentText = z.string().max(CONVERSATION_LIMITS.maxFragmentChars);

/**
 * `certainty: "known"` requires a confidence and `"unknown"` forbids one, so
 * a consumer never reads a guessed number as calibrated evidence.
 */
const inputFragmentEventSchema = z
  .looseObject({
    kind: z.literal("input_fragment"),
    utteranceId: id,
    sequence: conversationSequence,
    text: fragmentText,
    interval: conversationIntervalSchema.optional(),
    finalization: z.enum(["interim", "final", "unknown"]),
    certainty: z.enum(["known", "unknown"]),
    confidence: z.number().min(0).max(1).optional(),
    origin: z.enum(["user", "assistant", "unknown"]),
  })
  .refine((e) => (e.certainty === "known") === (e.confidence !== undefined), {
    message: "confidence is present exactly when certainty is known",
  });

export const conversationWireEventSchema = z.union([
  z.looseObject({
    kind: z.literal("ready"),
    model: z.string().max(MAX_ID_CHARS).optional(),
    api: z.string().max(MAX_ID_CHARS).optional(),
    input: conversationAudioFormatSchema,
    output: conversationAudioFormatSchema,
  }),
  inputFragmentEventSchema,
  z
    .looseObject({
      kind: z.literal("unassigned_input_fragment"),
      sequence: conversationSequence,
      text: fragmentText,
      sessionInterval: conversationIntervalSchema.optional(),
      timing: z.object({ kind: z.literal("unavailable") }).optional(),
      finalization: z.enum(["final", "unknown"]).optional(),
    })
    .refine((e) => !!e.sessionInterval !== !!e.timing && !("utteranceId" in e)),
  z.looseObject({
    kind: z.literal("unassigned_delegation"),
    handle: id,
    offsetMs: z.number().nonnegative(),
  }),
  z.looseObject({
    kind: z.literal("output_transcript"),
    outputId: id,
    sequence: conversationSequence,
    text: fragmentText,
    interval: conversationIntervalSchema.optional(),
  }),
  z.looseObject({
    kind: z.literal("audio"),
    outputId: id,
    sequence: conversationSequence,
    format: conversationAudioFormatSchema,
    pcm: conversationPcmSchema,
  }),
  z.looseObject({ kind: z.literal("interrupted"), outputId: id.optional() }),
]) satisfies z.ZodType<ConversationWireEvent>;

const conversationWorkReceiptShape = {
  conversationId: id,
  epoch: conversationEpoch,
  utteranceId: id.optional(),
  provenance: z.enum(["reviewed", "contextual"]).optional(),
  taskId: id.optional(),
  nativeHandle: id.optional(),
  requestId: id,
  turnId: id.optional(),
  sessionId: id.optional(),
  state: z.enum(["unknown", "queued", "running", "completed", "cancelled", "error", "refused"]),
  delivery: z.enum(["pending", "returned", "discarded", "unknown"]),
  recognized: z.string().max(CONVERSATION_LIMITS.maxUtteranceChars),
  submitted: z.string().max(CONVERSATION_LIMITS.maxCommitChars),
  reason: z.string().max(500).optional(),
};

const validWorkProvenance = (w: {
  provenance?: string;
  utteranceId?: string;
  taskId?: string;
  nativeHandle?: string;
}): boolean =>
  w.provenance === "contextual"
    ? !!w.taskId && !!w.nativeHandle && w.utteranceId === undefined
    : !!w.utteranceId && w.taskId === undefined && w.nativeHandle === undefined;
export const conversationWorkReceiptSchema = z
  .looseObject(conversationWorkReceiptShape)
  .refine(validWorkProvenance) as z.ZodType<ConversationWorkReceipt>;

const conversationOutputRecordShape = {
  epoch: conversationEpoch,
  outputId: id,
  generated: z.string().max(CONVERSATION_LIMITS.maxGeneratedChars),
  playback: conversationPlaybackSchema,
  playedSamples: sampleRangeSchema.optional(),
};

export const conversationOutputRecordSchema = z.looseObject(
  conversationOutputRecordShape,
) satisfies z.ZodType<ConversationOutputRecord>;

export const serverConversationOutputSchema = z.looseObject({
  type: z.literal("conversation_output"),
  conversationId: id,
  ...conversationOutputRecordShape,
}) satisfies z.ZodType<ServerConversationOutput>;

const limitValue = z.number().int().min(0);
export const conversationLimitsSchema = z.looseObject({
  maxAudioChunkBytes: limitValue,
  maxUtterances: limitValue,
  maxFragmentsPerUtterance: limitValue,
  maxFragmentChars: limitValue,
  maxUtteranceChars: limitValue,
  maxGeneratedChars: limitValue,
  maxPendingDialogueObservations: limitValue.optional(),
  maxPendingDialogueBytes: limitValue.optional(),
  maxCommitChars: limitValue,
  maxQueuedWork: limitValue,
  maxPendingNativeRequests: limitValue,
  maxFactChars: limitValue,
  maxOutputs: limitValue,
  maxConversationsPerConnection: limitValue,
}) satisfies z.ZodType<ConversationLimits>;

/**
 * The union `dialogueEvidenceSchema` refines. It stays unexported so the
 * published type remains `ZodType<DialogueEvidence>`; its parity with that
 * type is asserted where it is declared (#4896).
 */
const dialogueEvidenceUnion = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("voice"),
    conversationId: id,
    epoch: conversationEpoch,
    providerId: id,
    model: z.string().max(256).optional(),
    api: z.string().max(256).optional(),
    event: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("input_fragment"),
        utteranceId: id,
        sequence: conversationSequence,
        text: z.string().max(2000),
        interval: conversationIntervalSchema
          .transform((i) => ({ startMs: i.startMs, endMs: i.endMs }))
          .optional(),
        finalization: z.enum(["interim", "final", "unknown"]),
        certainty: z.enum(["known", "unknown"]),
        confidence: z.number().min(0).max(1).optional(),
        origin: z.enum(["user", "assistant", "unknown"]),
      }),
      z.object({
        kind: z.literal("unassigned_input_fragment"),
        sequence: conversationSequence,
        text: z.string().max(2000),
        sessionInterval: conversationIntervalSchema
          .transform((i) => ({ startMs: i.startMs, endMs: i.endMs }))
          .optional(),
        timing: z.object({ kind: z.literal("unavailable") }).optional(),
        finalization: z.enum(["final", "unknown"]).optional(),
      }),
      z.object({
        kind: z.literal("output_transcript"),
        outputId: id,
        sequence: conversationSequence,
        text: z.string().max(2000),
        interval: conversationIntervalSchema
          .transform((i) => ({ startMs: i.startMs, endMs: i.endMs }))
          .optional(),
      }),
    ]),
  }),
  z.object({
    kind: z.literal("voice_interruption"),
    conversationId: id,
    epoch: conversationEpoch,
    providerId: id,
    outputId: id.optional(),
  }),
  z
    .object({
      kind: z.literal("voice_end"),
      conversationId: id,
      epoch: conversationEpoch,
      providerId: id,
      startedAt: z.number().int().nonnegative(),
      endedAt: z.number().int().nonnegative(),
    })
    .refine((e) => e.endedAt >= e.startedAt, "A conversation cannot end before it started"),
  z.object({ kind: z.literal("request"), turnId: id, requestId: id.optional() }),
  z.object({
    kind: z.literal("backend"),
    turnId: id,
    start: conversationSequence,
    end: conversationSequence,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    text: z.string().max(2000),
  }),
]);
/** `true` only when both types are the same, so a key one of them adds or drops makes it `false`. */
type SameType<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? (<T>() => T extends B ? 1 : 2) extends <T>() => T extends A ? 1 : 2
      ? true
      : false
    : false;
type Assert<T extends true> = T;
/**
 * Fails `tsc --noEmit` unless the union is exactly `DialogueEvidence`. The
 * cast below hides it from the schema parity map (#4896).
 */
type _DialogueEvidenceParity = Assert<
  SameType<z.infer<typeof dialogueEvidenceUnion>, DialogueEvidence>
>;
export const dialogueEvidenceSchema = dialogueEvidenceUnion.refine(
  (e) =>
    e.kind !== "voice" ||
    (e.event.kind === "input_fragment"
      ? (e.event.certainty === "known") === (e.event.confidence !== undefined)
      : e.event.kind !== "unassigned_input_fragment" ||
        !!e.event.sessionInterval !== !!e.event.timing),
  "Invalid dialogue evidence certainty or timing",
) as z.ZodType<DialogueEvidence>;
export const dialogueRecordSchema = z.object({
  sequence: conversationEpoch,
  identity: z.string().min(1).max(2048),
  evidence: dialogueEvidenceSchema,
}) satisfies z.ZodType<DialogueRecord>;
export const dialoguePageSchema = z.object({
  cursor: z.string().max(2048).optional(),
  ownerId: id,
  sessionId: id.optional(),
  generation: conversationEpoch,
  through: conversationSequence,
  records: z.array(dialogueRecordSchema).max(200),
  before: conversationSequence.optional(),
  coverage: z.enum(["complete", "legacy", "partial"]),
}) satisfies z.ZodType<DialoguePage>;
export const serverDialogueHistorySchema = dialoguePageSchema.extend({
  type: z.literal("dialogue_history"),
  requestId: id.optional(),
}) satisfies z.ZodType<ServerDialogueHistory>;

export const serverConversationOpenedSchema = z.looseObject({
  historyCoverage: z
    .object({
      state: z.enum(["complete", "bounded", "partial", "unavailable"]),
      tailOmitted: z.boolean(),
      includedMessages: z.number().int().nonnegative().optional(),
    })
    .optional(),
  type: z.literal("conversation_opened"),
  historyGeneration: conversationEpoch.optional(),
  historyOwnerId: id.optional(),
  requestId: id.optional(),
  agentProviderId: id.optional(),
  conversationId: id,
  epoch: conversationEpoch,
  sessionId: id.optional(),
  providerId: id,
  providerSource: z.enum(["change", "saved", "host", "only"]).optional().catch(undefined),
  capabilities: conversationCapabilitiesSchema,
  disclosure: conversationDisclosureSchema,
  limits: conversationLimitsSchema,
  resync: z.looseObject({ work: z.number().int().min(0), outputs: z.number().int().min(0) }),
}) satisfies z.ZodType<ServerConversationOpened>;

export const serverConversationClosedSchema = z.looseObject({
  type: z.literal("conversation_closed"),
  requestId: id.optional(),
  conversationId: id,
  epoch: conversationEpoch,
  reason: z.enum([
    "stopped",
    "replaced",
    "disconnected",
    "provider_closed",
    "provider_error",
    "backpressure",
    "correlation",
    "refused",
  ]),
  message: z.string().max(500).optional(),
}) satisfies z.ZodType<ServerConversationClosed>;

export const serverConversationEventSchema = z.looseObject({
  retention: z.literal("unsaved").optional(),
  type: z.literal("conversation_event"),
  conversationId: id,
  epoch: conversationEpoch,
  event: conversationWireEventSchema,
}) satisfies z.ZodType<ServerConversationEvent>;

export const serverConversationWorkSchema = z
  .looseObject({
    type: z.literal("conversation_work"),
    ...conversationWorkReceiptShape,
  })
  .refine(validWorkProvenance)
  .transform((w) => w as ServerConversationWork);

export const serverConversationPermissionSchema = z.looseObject({
  type: z.literal("conversation_permission"),
  conversationId: id,
  epoch: conversationEpoch,
  sessionId: id,
  turnId: id,
  toolUseId: id,
  toolName: z.string().max(MAX_ID_CHARS),
  announce: z.boolean(),
}) satisfies z.ZodType<ServerConversationPermission>;

export const serverToolResolutionSchema = z.looseObject({
  type: z.literal("tool_resolution"),
  toolUseId: id,
  outcome: z.enum(["granted", "denied", "expired", "unknown"]),
  channel: approvalChannelSchema.optional().catch(undefined),
  reason: z.string().max(500).optional(),
  expiryCause: toolResolutionExpiryCauseSchema.optional().catch(undefined),
  networkScope: networkApprovalScopeSchema.optional().catch(undefined),
  grantedByGrant: z.boolean().optional().catch(undefined),
  ...sessionScoped,
}) satisfies z.ZodType<ServerToolResolution>;

/** One pending follow-up as the host reports it (#1002). */
export const queuedFollowUpViewSchema = z.looseObject({
  id,
  requestId: id.optional(),
  text: z.string().max(MAX_PROMPT_CHARS),
  textTruncated: z.boolean().optional().catch(undefined),
  attachmentCount: z.number().int().min(0).optional(),
  fileCount: z.number().int().min(0).optional(),
  source: optionalMessageSource,
  queuedAt: z.number(),
  // A label is decoration: a bad one is dropped, never the report.
  label: z.string().min(1).max(PILL_LABEL_MAX_CHARS).optional().catch(undefined),
}) satisfies z.ZodType<QueuedFollowUpView>;

/** Bounds a frame, not a policy: the host's own queue holds at most 50. */
const MAX_QUEUE_VIEW_ENTRIES = 256;

export const serverSessionQueueSchema = z.looseObject({
  type: z.literal("session_queue"),
  sessionId: id,
  followUps: z.array(queuedFollowUpViewSchema).max(MAX_QUEUE_VIEW_ENTRIES),
  started: queuedFollowUpViewSchema.extend({ turnId: id }).optional(),
  dropped: z
    .array(z.looseObject({ id, requestId: id.optional(), reason: z.string().max(500) }))
    .max(MAX_QUEUE_VIEW_ENTRIES)
    .optional(),
}) satisfies z.ZodType<ServerSessionQueue>;

export const serverChatRetiredSchema = z.looseObject({
  type: z.literal("chat_retired"),
  sessionId: id.optional(),
  historyOwnerIds: z.array(id).max(256),
  generation: z.number().int().min(1),
}) satisfies z.ZodType<ServerChatRetired>;

const attachmentReadEntrySchema = z.looseObject({
  fileId: z.string().regex(/^[a-f0-9-]{36}$/),
  turnId: id,
  outcome: z.enum([
    "read",
    "partial",
    "no_text",
    "encrypted",
    "malformed",
    "failed",
    "unavailable",
    "changed",
  ]),
  scope: z
    .union([
      z.looseObject({
        pages: z.tuple([z.number().int().positive(), z.number().int().positive()]),
        pageCount: z.number().int().nonnegative(),
      }),
      z.looseObject({
        bytes: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
        totalBytes: z.number().int().nonnegative(),
      }),
    ])
    .nullable(),
  at: z.number().int().nonnegative(),
}) satisfies z.ZodType<import("./protocol.js").AttachmentReadEntry>;

/** `GET /api/sessions/:id/attachment-reads` (#3589). */
export const sessionAttachmentReadsResponseSchema = z.looseObject({
  sessionId: id,
  reads: z.array(attachmentReadEntrySchema),
}) satisfies z.ZodType<import("./protocol.js").SessionAttachmentReadsResponse>;

export const serverAttachmentReadSchema = z.looseObject({
  type: z.literal("attachment_read"),
  sessionId: id,
  read: attachmentReadEntrySchema,
}) satisfies z.ZodType<import("./protocol.js").ServerAttachmentRead>;

export const serverUsageSchema = z.looseObject({
  type: z.literal("usage"),
  sessionId: id.optional(),
  turnId: id,
  usage: turnUsageSchema,
  observedAt: z.number().int().nonnegative(),
  budget: turnBudgetReceiptSchema.optional().catch(undefined),
}) satisfies z.ZodType<import("./protocol.js").ServerUsage>;

const serverScopeDecisionReceiptSchema = z.looseObject({
  type: z.literal("scope_decision_receipt"),
  sessionId: id,
  turnId: id,
  eventId: id,
  submissionId: id,
  state: z.enum([
    "accepted",
    "pending",
    "answered_elsewhere",
    "ended_before_answer",
    "refused",
    "failed",
  ]),
  reason: z.string().optional(),
}) satisfies z.ZodType<import("./protocol.js").ServerScopeDecisionReceipt>;
export const serverTurnJournalSchema = z.looseObject({
  type: z.literal("turn_journal"),
  sessionId: id,
  turnId: id,
  journal: turnJournalSummarySchema,
}) satisfies z.ZodType<import("./protocol.js").ServerTurnJournal>;

export const serverMessageSchema = z.discriminatedUnion("type", [
  serverScopeDecisionReceiptSchema,
  serverTurnJournalSchema,
  serverUsageSchema,
  serverChatRetiredSchema,
  serverAttachmentReadSchema,
  serverRetryReceiptSchema,
  serverHelloSchema,
  serverTextDeltaSchema,
  serverThinkingDeltaSchema,
  serverToolUseStartSchema,
  serverToolInputDeltaSchema,
  serverToolUseCompleteSchema,
  serverToolResultSchema,
  serverToolApprovalRequestSchema,
  serverGoogleReadAnsweredSchema,
  serverResultSchema,
  serverErrorSchema,
  serverStatusSchema,
  serverSessionInfoSchema,
  serverSessionHistorySchema,
  serverAskUserRequestSchema,
  serverAskUserListRequestSchema,
  serverAskUserRankRequestSchema,
  serverAskUserFormRequestSchema,
  serverAskAnswerReceiptSchema,
  serverPongSchema,
  serverLocationRequestSchema,
  serverMaskRequestSchema,
  serverMarkupRequestSchema,
  serverActivitySnapshotSchema,
  serverActivityDeltaSchema,
  serverMessageBlocksSchema,
  serverMessageLinksSchema,
  serverLocalExchangeResultSchema,
  serverHandoffDraftSchema,
  serverHandoffReceiptSchema,
  inboxSnapshotSchema,
  inboxDeltaSchema,
  serverToolResolutionSchema,
  serverSessionQueueSchema,
  serverSafetyHistorySchema,
  serverSafetyUpdateSchema,
  serverSafetyUnavailableSchema,
  serverDialogueHistorySchema,
  serverConversationOpenedSchema,
  serverLivePersonaSchema,
  serverConversationClosedSchema,
  serverConversationEventSchema,
  serverConversationWorkSchema,
  serverConversationOutputSchema,
  serverConversationPermissionSchema,
  serverLiveSettingsSchema,
  serverNetworkGrantsSchema,
]) satisfies z.ZodType<ServerMessage>;

/**
 * Parse + validate one inbound SERVER frame. Never throws.
 *
 * A caller should treat `ok: false` as "ignore this frame and report it", not
 * as a fatal condition — see the section header.
 */
export function parseServerMessage(
  raw: string | ArrayBufferView | ArrayBuffer,
): ParseFrameResult<ServerMessage> {
  const decoded = decodeServerFrame(raw);
  if (!decoded.ok) return decoded;
  const json = decoded.message;
  const parsed = serverMessageSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".");
    return {
      ok: false,
      error: path ? `${path}: ${issue?.message}` : (issue?.message ?? "Frame failed validation"),
    };
  }
  const message = parsed.data as ServerMessage;
  if (message.type === "inbox_snapshot" || message.type === "activity_snapshot") {
    // Zod records skip __proto__ before validating its value. These scalar
    // maps carry arbitrary IDs, so validate and restore that own entry at the
    // wire boundary without changing the exported record schema declarations.
    // The successful frame parse above has already validated the map's shape.
    const input = (json as { highWaterSeq: Record<string, unknown> }).highWaterSeq;
    if (Object.hasOwn(input, "__proto__")) {
      const valueSchema =
        message.type === "inbox_snapshot"
          ? inboxSnapshotSchema.shape.highWaterSeq.valueType
          : serverActivitySnapshotSchema.shape.highWaterSeq.valueType;
      const sequence = valueSchema.safeParse(input["__proto__"]);
      if (!sequence.success) {
        return {
          ok: false,
          error: `highWaterSeq.__proto__: ${sequence.error.issues[0]?.message ?? "Invalid sequence"}`,
        };
      }
      Object.defineProperty(message.highWaterSeq, "__proto__", {
        value: sequence.data,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return { ok: true, message };
}

/** One inbound server frame's JSON, inside the frame's size and nesting bounds. Never throws. */
function decodeServerFrame(raw: string | ArrayBufferView | ArrayBuffer): ParseFrameResult<unknown> {
  if (typeof raw !== "string") {
    if (raw.byteLength > MAX_SERVER_FRAME_BYTES) {
      return { ok: false, error: `Frame exceeds ${MAX_SERVER_FRAME_BYTES} bytes` };
    }
  }
  const text =
    typeof raw === "string" ? raw : new TextDecoder().decode(raw as unknown as ArrayBuffer);
  if (typeof raw === "string" && utf8ByteLength(text) > MAX_SERVER_FRAME_BYTES) {
    return { ok: false, error: `Frame exceeds ${MAX_SERVER_FRAME_BYTES} bytes` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: "Frame is not valid JSON" };
  }
  if (exceedsDepth(json, MAX_JSON_DEPTH)) {
    return { ok: false, error: `Frame nesting exceeds ${MAX_JSON_DEPTH} levels` };
  }
  return { ok: true, message: json };
}

/**
 * What a client keeps of a frame `parseServerMessage` refused because it is a
 * `google` approval request whose `input` parses as no Google card shape (#5478), or
 * `null` for any other frame. Never throws. Only `BrainUiClient` calls it, and
 * only after `parseServerMessage` refused the same frame.
 */
export function parseUnreadableGoogleApproval(
  raw: string | ArrayBufferView | ArrayBuffer,
): UnreadableGoogleApproval | null {
  const decoded = decodeServerFrame(raw);
  if (!decoded.ok) return null;
  const kept = unreadableGoogleApprovalSchema.safeParse(decoded.message);
  if (!kept.success) return null;
  const { toolUseId, toolName, input, sessionId, turnId, revision } = kept.data;
  return {
    type: "tool_approval_request",
    kind: "google",
    toolUseId,
    toolName,
    input,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

/** Strict intake input never accepts authority, profile or target overrides. */
export const queueAddRequestSchema = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  title: z.string().optional(),
  text: z.string().optional(),
  url: z.string().optional(),
}) satisfies z.ZodType<QueueAddRequest>;
export const queueAddResultSchema = z.looseObject({
  queued: z.literal(true),
  created: z.boolean(),
  threadId: id,
  itemId: id,
  stagingId: id,
}) satisfies z.ZodType<QueueAddResult>;

export type { TrustRule } from "@schlessera/brain-common/internal/taint-trust";
