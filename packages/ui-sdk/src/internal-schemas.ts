/**
 * Small leaf Zod schemas shared by `@schlessera/brain-ui-sdk/internal` and
 * `@schlessera/brain-ui-sdk/server` so importing those entries does not
 * eagerly construct the entire wire-protocol schema catalogue in
 * `schemas-definitions.ts`.
 */
import { z } from "zod";
import { isMcpTimingServerName } from "./protocol-helpers.js";
import type {
  ConversationAudioFormat,
  ConversationCapabilities,
  ConversationDisclosure,
  ConversationVoice,
  TurnFailure,
} from "./protocol.js";

const MAX_ID_CHARS = 256;
const inboxSeq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const hygieneReviewCountsSchema = z.strictObject({
  eligibleRemaining: inboxSeq,
  fixed: inboxSeq,
  dismissed: inboxSeq,
  snoozed: inboxSeq,
  nextSnoozeDueAt: z.string().nullable(),
  informationalNotShown: inboxSeq,
  kept: inboxSeq.default(0),
});

export const conversationSampleRateSchema = z.number().int().min(8_000).max(48_000);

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

export const conversationAudioFormatSchema = z.looseObject({
  encoding: z.literal("pcm16"),
  sampleRate: conversationSampleRateSchema,
  channels: z.literal(1),
}) satisfies z.ZodType<ConversationAudioFormat>;
