/**
 * Public wire-protocol validation entry (`@schlessera/brain-ui-sdk/schemas`).
 *
 * Every exported schema carries an explicit `z.ZodType<...>` contract so
 * `dist/schemas.d.ts` and `api-report/ui-sdk.txt` record protocol types rather
 * than expanded Zod builder ASTs (#5138, Option O2). The backing definitions in
 * `./schemas-definitions.ts` remain compile-time parity-checked in both
 * directions against `./protocol.ts` by `tests/schema-parity.test-d.ts`.
 */
import type { z } from "zod";
import {
  TrustRuleSchema as rawTrustRuleSchema,
  TrustedSourcesSchema as rawTrustedSourcesSchema,
  type TrustRule,
} from "@schlessera/brain-common/internal/taint-trust";
import type {
  ApprovalDisplay,
  AttachmentLimits,
  ClientActivitySubscribe,
  ClientActivityUnsubscribe,
  ClientAskAnswerStatus,
  ClientAskUserCancel,
  ClientAskUserFormResponse,
  ClientAskUserListResponse,
  ClientAskUserRankResponse,
  ClientAskUserResponse,
  ClientCancelRequest,
  ClientChatMessage,
  ClientConversationAudio,
  ClientConversationCommit,
  ClientConversationEndpoint,
  ClientConversationPlayback,
  ClientConversationStart,
  ClientConversationStop,
  ClientDialogueRead,
  ClientEnvironment,
  ClientHandoffPrepare,
  ClientHandoffPrepareCancel,
  ClientHandoffStatus,
  ClientHello,
  ClientInboxResolve,
  ClientInboxSnooze,
  ClientInboxSubscribe,
  ClientInboxUnsubscribe,
  ClientLocalExchange,
  ClientLocationError,
  ClientLocationResponse,
  ClientMarkupError,
  ClientMaskError,
  ClientMaskResponse,
  ClientMessage,
  ClientPing,
  ClientRetryStatus,
  ClientRetryTurn,
  ClientSessionResume,
  ClientToolApproval,
  ClientToolDenial,
  ClientTurnTiming,
  ConversationAudioFormat,
  ConversationCapabilities,
  ConversationDisclosure,
  ConversationEvidence,
  ConversationLimits,
  ConversationOutputRecord,
  ConversationPersonaRef,
  ConversationProfile,
  ConversationVoice,
  ConversationWireEvent,
  ConversationWorkReceipt,
  DialogueEvidence,
  DialoguePage,
  DialogueRecord,
  Draft,
  DraftAttachment,
  DraftListResponse,
  DraftRef,
  DraftSaveResponse,
  DraftSummary,
  HandoffRequest,
  HygieneAction,
  HygieneDiff,
  HygieneEffect,
  HygieneInput,
  HygieneMediaMatches,
  HygieneMediaPlan,
  HygieneMediaProbe,
  HygieneMediaReceipt,
  HygieneMediaRefusal,
  HygienePreviewRequest,
  HygieneReviewCommand,
  HygieneReviewMediaUndoCommand,
  HygieneReviewRead,
  HygieneReviewRequest,
  HygieneReviewState,
  HygieneWorktreeDetailsRead,
  InboxActionItem,
  InboxActionStatus,
  InboxChange,
  InboxDelta,
  InboxDismissReason,
  InboxItem,
  InboxItemBase,
  InboxOperation,
  InboxOption,
  InboxQueueItem,
  InboxQueueStatus,
  InboxSnapshot,
  InboxThread,
  InboxView,
  InboxWorkPayload,
  LiveDefault,
  LivePersona,
  LivePersonaListResponse,
  LivePersonaProviderStatus,
  LivePersonaStatus,
  LivePersonaSummary,
  LocalExchange,
  MessageBlock,
  MessageSource,
  NetworkApprovalOffer,
  NetworkApprovalScope,
  NetworkGrantView,
  QueueAddRequest,
  QueueAddResult,
  QueuedFollowUpView,
  ResolutionEffect,
  ServerActivityDelta,
  ServerActivitySnapshot,
  ServerAskAnswerReceipt,
  ServerAskUserFormRequest,
  ServerAskUserListRequest,
  ServerAskUserRankRequest,
  ServerAskUserRequest,
  ServerAttachmentRead,
  ServerChatRetired,
  ServerConversationClosed,
  ServerConversationEvent,
  ServerConversationOpened,
  ServerConversationOutput,
  ServerConversationPermission,
  ServerConversationWork,
  ServerDialogueHistory,
  ServerError,
  ServerHandoffDraft,
  ServerHandoffReceipt,
  ServerHello,
  ServerLivePersona,
  ServerLiveSettings,
  ServerLocalExchangeResult,
  ServerLocationRequest,
  ServerMarkupRequest,
  ServerMaskRequest,
  ServerMessage,
  ServerMessageBlocks,
  ServerMessageLinks,
  ServerNetworkGrants,
  ServerPong,
  ServerResultMessage,
  ServerRetryReceipt,
  ServerSessionHistory,
  ServerSessionInfo,
  ServerSessionQueue,
  ServerStatus,
  ServerTextDelta,
  ServerThinkingDelta,
  ServerToolApprovalRequest,
  ServerGoogleReadAnswered,
  ServerToolInputDelta,
  ServerToolResolution,
  ServerToolResult,
  ServerToolUseComplete,
  ServerToolUseStart,
  ServerTurnJournal,
  ServerUsage,
  SessionAttachmentReadsResponse,
  SessionDraftLimits,
  SessionNetworkGrantsResponse,
  SessionRecovery,
  SessionWorkerProfile,
  StateRoomObservation,
  ToolResolutionExpiryCause,
  TurnBudgetReceipt,
  TurnJournalSummary,
  TurnScopeSummary,
  V1ResolutionEffect,
  VoiceLiveSettings,
  VoiceSettingsResponse,
} from "./protocol.js";
import {
  safetyCapabilitiesSchema as rawSafetyCapabilitiesSchema,
  safetyFutureCommitSchema as rawSafetyFutureCommitSchema,
  safetyFuturePrepareSchema as rawSafetyFuturePrepareSchema,
  safetyFuturePreparedSchema as rawSafetyFuturePreparedSchema,
  safetyFutureResultSchema as rawSafetyFutureResultSchema,
  safetyFutureStatusSchema as rawSafetyFutureStatusSchema,
  safetyPageSchema as rawSafetyPageSchema,
  safetyProjectionSchema as rawSafetyProjectionSchema,
  safetyReviewBodySchema as rawSafetyReviewBodySchema,
  safetyReviewReceiptSchema as rawSafetyReviewReceiptSchema,
  safetyReviewResponseSchema as rawSafetyReviewResponseSchema,
  safetySessionKeySchema as rawSafetySessionKeySchema,
  safetyUpdateSchema as rawSafetyUpdateSchema,
  type SafetyCapabilities,
  type SafetyFutureCommit,
  type SafetyFuturePrepare,
  type SafetyFuturePrepared,
  type SafetyFutureResult,
  type SafetyFutureStatus,
  type SafetyHistoryProjection,
  type SafetyPage,
  type SafetyReviewBody,
  type SafetyReviewReceipt,
  type SafetyReviewResponse,
  type SafetySessionKey,
  type SafetyUpdate,
} from "./safety.js";
import * as raw from "./schemas-definitions.js";

export {
  MAX_CLIENT_FRAME_BYTES,
  MAX_CLIENT_TURN_RECEIPT_BYTES,
  MAX_PROMPT_CHARS,
  MAX_SERVER_FRAME_BYTES,
  classifySessionRecoveryResponse,
  parseClientMessage,
  parseServerMessage,
  validateResolutionEffect,
  type ParseFrameResult,
} from "./schemas-definitions.js";

export { attachmentFileSchema, sharedFileMetaSchema } from "./track-schemas.js";
export {
  parseTrustOrigin,
  parseTrustTunnel,
  parseTrustGithub,
} from "@schlessera/brain-common/internal/taint-trust";

export const TrustRuleSchema: z.ZodType<TrustRule> = rawTrustRuleSchema;
export const TrustedSourcesSchema: z.ZodType<TrustRule[]> = rawTrustedSourcesSchema;

export const safetyFutureStatusSchema: z.ZodType<SafetyFutureStatus> = rawSafetyFutureStatusSchema;
export const safetyFuturePrepareSchema: z.ZodType<SafetyFuturePrepare> =
  rawSafetyFuturePrepareSchema;
export const safetyFutureCommitSchema: z.ZodType<SafetyFutureCommit> = rawSafetyFutureCommitSchema;
export const safetyFuturePreparedSchema: z.ZodType<SafetyFuturePrepared> =
  rawSafetyFuturePreparedSchema;
export const safetyFutureResultSchema: z.ZodType<SafetyFutureResult> = rawSafetyFutureResultSchema;
export const safetyProjectionSchema: z.ZodType<SafetyHistoryProjection> = rawSafetyProjectionSchema;
export const safetyReviewBodySchema: z.ZodType<SafetyReviewBody> = rawSafetyReviewBodySchema;
export const safetyReviewReceiptSchema: z.ZodType<SafetyReviewReceipt> =
  rawSafetyReviewReceiptSchema;
export const safetyReviewResponseSchema: z.ZodType<SafetyReviewResponse> =
  rawSafetyReviewResponseSchema;
export const safetySessionKeySchema: z.ZodType<SafetySessionKey> = rawSafetySessionKeySchema;
export const safetyPageSchema: z.ZodType<SafetyPage> = rawSafetyPageSchema;
export const safetyUpdateSchema: z.ZodType<SafetyUpdate> = rawSafetyUpdateSchema;
export const safetyCapabilitiesSchema: z.ZodType<SafetyCapabilities> = rawSafetyCapabilitiesSchema;

export const clientEnvironmentSchema: z.ZodType<ClientEnvironment> = raw.clientEnvironmentSchema;
export const clientHelloSchema: z.ZodType<ClientHello> = raw.clientHelloSchema;
export const messageSourceSchema: z.ZodType<MessageSource> = raw.messageSourceSchema;
export const localExchangeSchema: z.ZodType<LocalExchange> = raw.localExchangeSchema;
export const clientLocalExchangeSchema: z.ZodType<ClientLocalExchange> =
  raw.clientLocalExchangeSchema;
export const handoffRequestSchema: z.ZodType<HandoffRequest> = raw.handoffRequestSchema;
export const clientHandoffPrepareSchema: z.ZodType<ClientHandoffPrepare> =
  raw.clientHandoffPrepareSchema;
export const clientHandoffPrepareCancelSchema: z.ZodType<ClientHandoffPrepareCancel> =
  raw.clientHandoffPrepareCancelSchema;
export const clientHandoffStatusSchema: z.ZodType<ClientHandoffStatus> =
  raw.clientHandoffStatusSchema;
export const draftRefSchema: z.ZodType<DraftRef> = raw.draftRefSchema;
export const clientChatMessageSchema: z.ZodType<ClientChatMessage> = raw.clientChatMessageSchema;
export const clientToolApprovalSchema: z.ZodType<ClientToolApproval> = raw.clientToolApprovalSchema;
export const clientToolDenialSchema: z.ZodType<ClientToolDenial> = raw.clientToolDenialSchema;
export const clientCancelSchema: z.ZodType<ClientCancelRequest> = raw.clientCancelSchema;
export const clientSessionResumeSchema: z.ZodType<ClientSessionResume> =
  raw.clientSessionResumeSchema;
export const clientAskUserResponseSchema: z.ZodType<ClientAskUserResponse> =
  raw.clientAskUserResponseSchema;
export const clientAskUserCancelSchema: z.ZodType<ClientAskUserCancel> =
  raw.clientAskUserCancelSchema;
export const clientAskUserListResponseSchema: z.ZodType<ClientAskUserListResponse> =
  raw.clientAskUserListResponseSchema;
export const clientAskUserFormResponseSchema: z.ZodType<ClientAskUserFormResponse> =
  raw.clientAskUserFormResponseSchema;
export const clientAskUserRankResponseSchema: z.ZodType<ClientAskUserRankResponse> =
  raw.clientAskUserRankResponseSchema;
export const clientAskAnswerStatusSchema: z.ZodType<ClientAskAnswerStatus> =
  raw.clientAskAnswerStatusSchema;
export const clientPingSchema: z.ZodType<ClientPing> = raw.clientPingSchema;
export const clientLocationResponseSchema: z.ZodType<ClientLocationResponse> =
  raw.clientLocationResponseSchema;
export const clientLocationErrorSchema: z.ZodType<ClientLocationError> =
  raw.clientLocationErrorSchema;
export const clientMaskResponseSchema: z.ZodType<ClientMaskResponse> = raw.clientMaskResponseSchema;
export const clientMaskErrorSchema: z.ZodType<ClientMaskError> = raw.clientMaskErrorSchema;
export const clientMarkupErrorSchema: z.ZodType<ClientMarkupError> = raw.clientMarkupErrorSchema;
export const clientActivitySubscribeSchema: z.ZodType<ClientActivitySubscribe> =
  raw.clientActivitySubscribeSchema;
export const clientActivityUnsubscribeSchema: z.ZodType<ClientActivityUnsubscribe> =
  raw.clientActivityUnsubscribeSchema;
export const clientRetryTurnSchema: z.ZodType<ClientRetryTurn> = raw.clientRetryTurnSchema;
export const clientRetryStatusSchema: z.ZodType<ClientRetryStatus> = raw.clientRetryStatusSchema;
export const inboxViewSchema: z.ZodType<InboxView> = raw.inboxViewSchema;
export const inboxQueueStatusSchema: z.ZodType<InboxQueueStatus> = raw.inboxQueueStatusSchema;
export const inboxActionStatusSchema: z.ZodType<InboxActionStatus> = raw.inboxActionStatusSchema;
export const inboxDismissReasonSchema: z.ZodType<InboxDismissReason> = raw.inboxDismissReasonSchema;
export const inboxOperationSchema: z.ZodType<InboxOperation> = raw.inboxOperationSchema;
export const inboxWorkPayloadSchema: z.ZodType<InboxWorkPayload> = raw.inboxWorkPayloadSchema;
export const hygieneInputSchema: z.ZodType<HygieneInput> = raw.hygieneInputSchema;
export const hygieneDiffSchema: z.ZodType<HygieneDiff> = raw.hygieneDiffSchema;
export const hygieneEffectSchema: z.ZodType<HygieneEffect> = raw.hygieneEffectSchema;
export const hygieneMediaRefusalSchema: z.ZodType<HygieneMediaRefusal> =
  raw.hygieneMediaRefusalSchema;
export const hygieneMediaMatchesSchema: z.ZodType<HygieneMediaMatches> =
  raw.hygieneMediaMatchesSchema;
export const hygieneMediaProbeSchema: z.ZodType<HygieneMediaProbe> = raw.hygieneMediaProbeSchema;
export const hygieneMediaPlanSchema: z.ZodType<HygieneMediaPlan> = raw.hygieneMediaPlanSchema;
export const hygieneMediaReceiptSchema: z.ZodType<HygieneMediaReceipt> =
  raw.hygieneMediaReceiptSchema;
export const hygieneOutcomeSchema: z.ZodType<NonNullable<HygieneAction["outcome"]>> =
  raw.hygieneOutcomeSchema;
export const hygieneActionSchema: z.ZodType<HygieneAction> = raw.hygieneActionSchema;
export const hygieneReviewCommandSchema: z.ZodType<HygieneReviewCommand> =
  raw.hygieneReviewCommandSchema;
export const hygieneReviewMediaUndoCommandSchema: z.ZodType<HygieneReviewMediaUndoCommand> =
  raw.hygieneReviewMediaUndoCommandSchema;
export const hygieneReviewRequestSchema: z.ZodType<HygieneReviewRequest> =
  raw.hygieneReviewRequestSchema;
export const hygienePreviewRequestSchema: z.ZodType<HygienePreviewRequest> =
  raw.hygienePreviewRequestSchema;
export const resolutionEffectSchema: z.ZodType<ResolutionEffect> = raw.resolutionEffectSchema;
export const v1ResolutionEffectSchema: z.ZodType<V1ResolutionEffect> = raw.v1ResolutionEffectSchema;
export const inboxOptionSchema: z.ZodType<InboxOption> = raw.inboxOptionSchema;
export const clientInboxResolveSchema: z.ZodType<ClientInboxResolve> = raw.clientInboxResolveSchema;
export const clientInboxSnoozeSchema: z.ZodType<ClientInboxSnooze> = raw.clientInboxSnoozeSchema;
export const clientInboxSubscribeSchema: z.ZodType<ClientInboxSubscribe> =
  raw.clientInboxSubscribeSchema;
export const clientInboxUnsubscribeSchema: z.ZodType<ClientInboxUnsubscribe> =
  raw.clientInboxUnsubscribeSchema;
export const conversationSampleRateSchema: z.ZodType<number> = raw.conversationSampleRateSchema;
export const clientDialogueReadSchema: z.ZodType<ClientDialogueRead> = raw.clientDialogueReadSchema;
export const clientConversationStartSchema: z.ZodType<ClientConversationStart> =
  raw.clientConversationStartSchema;
export const clientConversationAudioSchema: z.ZodType<ClientConversationAudio> =
  raw.clientConversationAudioSchema;
export const clientConversationEndpointSchema: z.ZodType<ClientConversationEndpoint> =
  raw.clientConversationEndpointSchema;
export const clientConversationCommitSchema: z.ZodType<ClientConversationCommit> =
  raw.clientConversationCommitSchema;
export const clientConversationPlaybackSchema: z.ZodType<ClientConversationPlayback> =
  raw.clientConversationPlaybackSchema;
export const clientConversationStopSchema: z.ZodType<ClientConversationStop> =
  raw.clientConversationStopSchema;
export const clientTurnTimingSchema: z.ZodType<ClientTurnTiming> = raw.clientTurnTimingSchema;
export const clientMessageSchema: z.ZodType<ClientMessage> = raw.clientMessageSchema;
export const messageBlockSchema: z.ZodType<MessageBlock> = raw.messageBlockSchema;
export const turnBudgetReceiptSchema: z.ZodType<TurnBudgetReceipt> = raw.turnBudgetReceiptSchema;
export const turnScopeSummarySchema: z.ZodType<TurnScopeSummary> = raw.turnScopeSummarySchema;
export const turnJournalSummarySchema: z.ZodType<TurnJournalSummary> = raw.turnJournalSummarySchema;
export const sessionDraftLimitsSchema: z.ZodType<SessionDraftLimits> = raw.sessionDraftLimitsSchema;
export const attachmentLimitsSchema: z.ZodType<AttachmentLimits> = raw.attachmentLimitsSchema;
export const serverHelloSchema: z.ZodType<ServerHello> = raw.serverHelloSchema;
export const draftSummarySchema: z.ZodType<DraftSummary> = raw.draftSummarySchema;
export const draftListResponseSchema: z.ZodType<DraftListResponse> = raw.draftListResponseSchema;
export const draftAttachmentSchema: z.ZodType<DraftAttachment> = raw.draftAttachmentSchema;
export const draftSchema: z.ZodType<Draft> = raw.draftSchema;
export const draftSaveResponseSchema: z.ZodType<DraftSaveResponse> = raw.draftSaveResponseSchema;
export const sessionRecoverySchema: z.ZodType<SessionRecovery> = raw.sessionRecoverySchema;
export const serverTextDeltaSchema: z.ZodType<ServerTextDelta> = raw.serverTextDeltaSchema;
export const serverThinkingDeltaSchema: z.ZodType<ServerThinkingDelta> =
  raw.serverThinkingDeltaSchema;
export const serverToolUseStartSchema: z.ZodType<ServerToolUseStart> = raw.serverToolUseStartSchema;
export const serverToolInputDeltaSchema: z.ZodType<ServerToolInputDelta> =
  raw.serverToolInputDeltaSchema;
export const serverToolUseCompleteSchema: z.ZodType<ServerToolUseComplete> =
  raw.serverToolUseCompleteSchema;
export const serverToolResultSchema: z.ZodType<ServerToolResult> = raw.serverToolResultSchema;
export const approvalDisplaySchema: z.ZodType<ApprovalDisplay> = raw.approvalDisplaySchema;
export const networkApprovalScopeSchema: z.ZodType<NetworkApprovalScope> =
  raw.networkApprovalScopeSchema;
export const toolResolutionExpiryCauseSchema: z.ZodType<ToolResolutionExpiryCause> =
  raw.toolResolutionExpiryCauseSchema;
export const networkApprovalOfferSchema: z.ZodType<NetworkApprovalOffer> =
  raw.networkApprovalOfferSchema;
export const networkGrantViewSchema: z.ZodType<NetworkGrantView> = raw.networkGrantViewSchema;
export const sessionNetworkGrantsResponseSchema: z.ZodType<SessionNetworkGrantsResponse> =
  raw.sessionNetworkGrantsResponseSchema;
export const serverNetworkGrantsSchema: z.ZodType<ServerNetworkGrants> =
  raw.serverNetworkGrantsSchema;
export const serverToolApprovalRequestSchema: z.ZodType<ServerToolApprovalRequest> =
  raw.serverToolApprovalRequestSchema;
export const serverGoogleReadAnsweredSchema: z.ZodType<ServerGoogleReadAnswered> =
  raw.serverGoogleReadAnsweredSchema;
export const stateRoomObservationSchema: z.ZodType<StateRoomObservation> =
  raw.stateRoomObservationSchema;
export const serverResultSchema: z.ZodType<ServerResultMessage> = raw.serverResultSchema;
export const serverErrorSchema: z.ZodType<ServerError> = raw.serverErrorSchema;
export const serverStatusSchema: z.ZodType<ServerStatus> = raw.serverStatusSchema;
export const sessionWorkerProfileSchema: z.ZodType<SessionWorkerProfile> =
  raw.sessionWorkerProfileSchema;
export const serverSessionInfoSchema: z.ZodType<ServerSessionInfo> = raw.serverSessionInfoSchema;
export const serverSessionHistorySchema: z.ZodType<ServerSessionHistory> =
  raw.serverSessionHistorySchema;
export const serverAskUserRequestSchema: z.ZodType<ServerAskUserRequest> =
  raw.serverAskUserRequestSchema;
export const serverAskUserListRequestSchema: z.ZodType<ServerAskUserListRequest> =
  raw.serverAskUserListRequestSchema;
export const serverAskUserFormRequestSchema: z.ZodType<ServerAskUserFormRequest> =
  raw.serverAskUserFormRequestSchema;
export const serverAskUserRankRequestSchema: z.ZodType<ServerAskUserRankRequest> =
  raw.serverAskUserRankRequestSchema;
export const serverLocationRequestSchema: z.ZodType<ServerLocationRequest> =
  raw.serverLocationRequestSchema;
export const serverMaskRequestSchema: z.ZodType<ServerMaskRequest> = raw.serverMaskRequestSchema;
export const serverMarkupRequestSchema: z.ZodType<ServerMarkupRequest> =
  raw.serverMarkupRequestSchema;
export const serverActivitySnapshotSchema: z.ZodType<ServerActivitySnapshot> =
  raw.serverActivitySnapshotSchema;
export const serverActivityDeltaSchema: z.ZodType<ServerActivityDelta> =
  raw.serverActivityDeltaSchema;
export const serverMessageBlocksSchema: z.ZodType<ServerMessageBlocks> =
  raw.serverMessageBlocksSchema;
export const serverMessageLinksSchema: z.ZodType<ServerMessageLinks> = raw.serverMessageLinksSchema;
export const serverLocalExchangeResultSchema: z.ZodType<ServerLocalExchangeResult> =
  raw.serverLocalExchangeResultSchema;
export const serverRetryReceiptSchema: z.ZodType<ServerRetryReceipt> = raw.serverRetryReceiptSchema;
export const serverHandoffDraftSchema: z.ZodType<ServerHandoffDraft> = raw.serverHandoffDraftSchema;
export const serverHandoffReceiptSchema: z.ZodType<ServerHandoffReceipt> =
  raw.serverHandoffReceiptSchema;
export const serverAskAnswerReceiptSchema: z.ZodType<ServerAskAnswerReceipt> =
  raw.serverAskAnswerReceiptSchema;
export const serverPongSchema: z.ZodType<ServerPong> = raw.serverPongSchema;
export const inboxThreadSchema: z.ZodType<InboxThread> = raw.inboxThreadSchema;
export const inboxItemBaseSchema: z.ZodType<InboxItemBase> = raw.inboxItemBaseSchema;
export const inboxQueueItemSchema: z.ZodType<InboxQueueItem> = raw.inboxQueueItemSchema;
export const inboxActionItemSchema: z.ZodType<InboxActionItem> = raw.inboxActionItemSchema;
export const hygieneWorktreeDetailsReadSchema: z.ZodType<HygieneWorktreeDetailsRead> =
  raw.hygieneWorktreeDetailsReadSchema;
export const inboxItemSchema: z.ZodType<InboxItem> = raw.inboxItemSchema;
export const inboxChangeSchema: z.ZodType<InboxChange> = raw.inboxChangeSchema;
export const inboxSnapshotSchema: z.ZodType<InboxSnapshot> = raw.inboxSnapshotSchema;
export const inboxDeltaSchema: z.ZodType<InboxDelta> = raw.inboxDeltaSchema;
export const conversationEvidenceSchema: z.ZodType<ConversationEvidence> =
  raw.conversationEvidenceSchema;
export const conversationCapabilitiesSchema: z.ZodType<ConversationCapabilities> =
  raw.conversationCapabilitiesSchema;
export const conversationDisclosureSchema: z.ZodType<ConversationDisclosure> =
  raw.conversationDisclosureSchema;
export const conversationVoiceSchema: z.ZodType<ConversationVoice> = raw.conversationVoiceSchema;
export const conversationProfileSchema: z.ZodType<ConversationProfile> =
  raw.conversationProfileSchema;
export const conversationProfilesSchema: z.ZodType<ConversationProfile[]> =
  raw.conversationProfilesSchema;
export const liveDefaultSchema: z.ZodType<LiveDefault> = raw.liveDefaultSchema;
export const serverLiveSettingsSchema: z.ZodType<ServerLiveSettings> = raw.serverLiveSettingsSchema;
export const voiceLiveSettingsSchema: z.ZodType<VoiceLiveSettings> = raw.voiceLiveSettingsSchema;
export const conversationPersonaRefSchema: z.ZodType<ConversationPersonaRef> =
  raw.conversationPersonaRefSchema;
export const livePersonaSummarySchema: z.ZodType<LivePersonaSummary> = raw.livePersonaSummarySchema;
export const livePersonaSchema: z.ZodType<LivePersona> = raw.livePersonaSchema;
export const livePersonaListResponseSchema: z.ZodType<LivePersonaListResponse> =
  raw.livePersonaListResponseSchema;
export const livePersonaProviderStatusSchema: z.ZodType<LivePersonaProviderStatus> =
  raw.livePersonaProviderStatusSchema;
export const livePersonaStatusSchema: z.ZodType<LivePersonaStatus> = raw.livePersonaStatusSchema;
export const voiceSettingsResponseSchema: z.ZodType<VoiceSettingsResponse> =
  raw.voiceSettingsResponseSchema;
export const serverLivePersonaSchema: z.ZodType<ServerLivePersona> = raw.serverLivePersonaSchema;
export const conversationAudioFormatSchema: z.ZodType<ConversationAudioFormat> =
  raw.conversationAudioFormatSchema;
export const conversationWireEventSchema: z.ZodType<ConversationWireEvent> =
  raw.conversationWireEventSchema;
export const conversationWorkReceiptSchema: z.ZodType<ConversationWorkReceipt> =
  raw.conversationWorkReceiptSchema;
export const conversationOutputRecordSchema: z.ZodType<ConversationOutputRecord> =
  raw.conversationOutputRecordSchema;
export const serverConversationOutputSchema: z.ZodType<ServerConversationOutput> =
  raw.serverConversationOutputSchema;
export const conversationLimitsSchema: z.ZodType<ConversationLimits> = raw.conversationLimitsSchema;
export const dialogueEvidenceSchema: z.ZodType<DialogueEvidence> = raw.dialogueEvidenceSchema;
export const dialogueRecordSchema: z.ZodType<DialogueRecord> = raw.dialogueRecordSchema;
export const dialoguePageSchema: z.ZodType<DialoguePage> = raw.dialoguePageSchema;
export const serverDialogueHistorySchema: z.ZodType<ServerDialogueHistory> =
  raw.serverDialogueHistorySchema;
export const serverConversationOpenedSchema: z.ZodType<ServerConversationOpened> =
  raw.serverConversationOpenedSchema;
export const serverConversationClosedSchema: z.ZodType<ServerConversationClosed> =
  raw.serverConversationClosedSchema;
export const serverConversationEventSchema: z.ZodType<ServerConversationEvent> =
  raw.serverConversationEventSchema;
export const serverConversationPermissionSchema: z.ZodType<ServerConversationPermission> =
  raw.serverConversationPermissionSchema;
export const serverToolResolutionSchema: z.ZodType<ServerToolResolution> =
  raw.serverToolResolutionSchema;
export const queuedFollowUpViewSchema: z.ZodType<QueuedFollowUpView> = raw.queuedFollowUpViewSchema;
export const serverSessionQueueSchema: z.ZodType<ServerSessionQueue> = raw.serverSessionQueueSchema;
export const serverChatRetiredSchema: z.ZodType<ServerChatRetired> = raw.serverChatRetiredSchema;
export const sessionAttachmentReadsResponseSchema: z.ZodType<SessionAttachmentReadsResponse> =
  raw.sessionAttachmentReadsResponseSchema;
export const serverAttachmentReadSchema: z.ZodType<ServerAttachmentRead> =
  raw.serverAttachmentReadSchema;
export const serverUsageSchema: z.ZodType<ServerUsage> = raw.serverUsageSchema;
export const serverTurnJournalSchema: z.ZodType<ServerTurnJournal> = raw.serverTurnJournalSchema;
export const serverMessageSchema: z.ZodType<ServerMessage> = raw.serverMessageSchema;
export const queueAddRequestSchema: z.ZodType<QueueAddRequest> = raw.queueAddRequestSchema;
export const queueAddResultSchema: z.ZodType<QueueAddResult> = raw.queueAddResultSchema;
export const hygieneReviewStateSchema: z.ZodType<HygieneReviewState> = raw.hygieneReviewStateSchema;
export const hygieneReviewReadSchema: z.ZodType<HygieneReviewRead> = raw.hygieneReviewReadSchema;
export const serverConversationWorkSchema: z.ZodType<ServerConversationWork> =
  raw.serverConversationWorkSchema;
