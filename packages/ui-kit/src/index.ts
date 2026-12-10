/**
 * @schlessera/brain-ui-kit — the brain-kit design kit.
 *
 * Presentational React components only: props in, callbacks out. No stores, no
 * fetch, no ambient configuration, no browser globals (D13, enforced by
 * `scripts/checks/check-kit-purity.ts`). Everything stateful lives in
 * `@schlessera/brain-ui-react`, which consumes this package.
 *
 * The tokens ship as CSS, in two forms:
 *   `@schlessera/brain-ui-kit/theme.css`  — the @theme block, for a consumer
 *                                           with its own Tailwind v4 build
 *   `@schlessera/brain-ui-kit/styles.css` — precompiled, for one without
 *
 * LOADING ONE OF THEM IS MANDATORY. Every colour a component renders resolves
 * through a `--bk-*` custom property with no fallback, so without the
 * stylesheet the components render with no colour at all — as do the `breathe`
 * keyframe, the three font families and the interaction states.
 *
 * That is deliberate. A fallback would let a consumer who forgot the stylesheet
 * render in the DARK palette whatever theme they asked for, which is a failure
 * that looks deliberate and ships; no colour is a failure that gets fixed in
 * minutes. See `src/tokens.ts` for the full reasoning.
 */

/* Tokens and shared unions. */
export { color, font, z, LAYERS } from "./tokens.js";
// The token tables, their `TokenName` keys and the canvas palettes are
// first-party only, in `./internal` (#1053): ui-react reads them where there
// is no document. A consumer references the `--bk-*` custom properties.
export type {
  ActionEmphasis,
  ActionKind,
  AttachmentKind,
  AttachmentTone,
  ButtonTone,
  CalloutVariant,
  ChipVariant,
  ContactKind,
  ContactTone,
  DeltaTone,
  Emphasis,
  EmptyTone,
  EmptyVariant,
  ComposerVariant,
  FeedbackValue,
  FileKind,
  InkTone,
  LabelTone,
  ListRowVariant,
  MessageRole,
  QuoteTone,
  QueueState,
  RunState,
  RunToolState,
  ScreenHeaderVariant,
  StepListVariant,
  StepState,
  StreamPhase,
  SubtitleTone,
  SuggestionTone,
  ToastTone,
  Tone,
  ToggleTone,
  TraceState,
  ValueTone,
  ViewState,
} from "./types.js";

/* Primitives. */
export { BrandMark, type BrandMarkProps } from "./primitives/BrandMark.js";
export { Button, type ButtonProps } from "./primitives/Button.js";
export { Callout, type CalloutProps } from "./primitives/Callout.js";
export { Chip, type ChipProps } from "./primitives/Chip.js";
export { DiffBlock, type DiffBlockProps } from "./primitives/DiffBlock.js";
export { ICONS, Icon, type IconName, type IconProps } from "./primitives/Icon.js";
export { Label, type LabelProps } from "./primitives/Label.js";
export { Meter, type MeterProps } from "./primitives/Meter.js";
export { PathRef, type PathRefProps } from "./primitives/PathRef.js";
export { StatusDot, type StatusDotProps } from "./primitives/StatusDot.js";
export { Surface, type SurfaceProps } from "./primitives/Surface.js";
export { Toggle, type ToggleProps } from "./primitives/Toggle.js";

/* Rows and lists. */
export { ChoiceOption, type ChoiceOptionProps } from "./rows/ChoiceOption.js";
export { FileRow, type FileRowProps } from "./rows/FileRow.js";
export { FilterRow, type FilterItem, type FilterRowProps } from "./rows/FilterRow.js";
export { ItemCard, type ItemCardAction, type ItemCardProps } from "./rows/ItemCard.js";
export { ListRow, type ListRowProps } from "./rows/ListRow.js";
export { QueueItemRow, type QueueItemRowProps } from "./rows/QueueItemRow.js";

/* Evidence and data. */
export { BarList, type BarListProps, type BarListRow } from "./evidence/BarList.js";
export {
  DataTable,
  type DataTableCell,
  type DataTableColumn,
  type DataTableProps,
  type DataTableRow,
} from "./evidence/DataTable.js";
export { Receipt, type ReceiptProps, type ReceiptRow } from "./evidence/Receipt.js";
export { SearchResultCard, type SearchResultCardProps } from "./evidence/SearchResultCard.js";
export {
  UntrustedText,
  registrableDomain,
  type UntrustedTextProps,
} from "./evidence/UntrustedText.js";
export { TraceSteps, type TraceStep, type TraceStepsProps } from "./evidence/TraceSteps.js";

/* Decision surfaces. */
export {
  HygieneCard,
  HygieneEnd,
  HygieneBlocker,
  type HygieneCardProps,
} from "./decisions/HygieneCard.js";
export { ActionCard, type ActionCardProps } from "./decisions/ActionCard.js";
export {
  EffectPreview,
  effectLineCount,
  type EffectPreviewProps,
} from "./decisions/EffectPreview.js";
export {
  DispositionBar,
  type DispositionBarProps,
  type DispositionControl,
} from "./decisions/DispositionBar.js";
export { ApprovalCard, type ApprovalCardProps } from "./decisions/ApprovalCard.js";
export {
  NetworkApprovalCard,
  defaultNetworkOutcomeLabel,
  type NetworkApprovalCardProps,
  type NetworkApprovalScopeChoice,
  type NetworkApprovalState,
} from "./decisions/NetworkApprovalCard.js";
export { ApprovalStack, type ApprovalStackProps } from "./decisions/ApprovalStack.js";
export {
  AskUserCard,
  type AskUserCardProps,
  type AskUserOption,
  type AskUserState,
} from "./decisions/AskUserCard.js";
export {
  AskUserGroupCard,
  type AskUserGroupCardProps,
  type AskUserGroupQuestion,
} from "./decisions/AskUserGroupCard.js";
export {
  AskUserListCard,
  type AskUserListCardProps,
  type AskUserListItem,
  type AskUserListOption,
  type AskUserListState,
  type AskUserListSubmission,
} from "./decisions/AskUserListCard.js";
export {
  NotificationCard,
  type NotificationAction,
  type NotificationCardProps,
} from "./decisions/NotificationCard.js";

/* States. */
export { Placeholder, type PlaceholderProps } from "./states/Placeholder.js";
export type { GhostRole, GhostSpec } from "./internal/GhostText.js";

/* In-chat content blocks — the shapes an answer can take inside a transcript. */
export { CodeBlock, type CodeBlockProps } from "./blocks/CodeBlock.js";
export {
  ContactCard,
  type ContactAction,
  type ContactCardProps,
  type ContactFact,
} from "./blocks/ContactCard.js";
export { Disclosure, type DisclosureProps } from "./blocks/Disclosure.js";
export { Tray, type TrayProps } from "./blocks/Tray.js";
export { FeedbackRow, type FeedbackRowProps } from "./blocks/FeedbackRow.js";
export { LinkPreviewCard, type LinkPreviewCardProps } from "./blocks/LinkPreviewCard.js";
export {
  TrackerPillList,
  type TrackerAction,
  type TrackerEvent,
  type TrackerPillListProps,
} from "./blocks/TrackerPillList.js";
/* `mercY` and `step` are exported from the module but deliberately NOT from
 * here: they are the projection's internals, `tests/mapview-projection.test.ts`
 * imports them directly, and `step` is far too generic a name to put into a
 * published package's top-level namespace. */
export {
  MapView,
  type MapCluster,
  type MapLand,
  type MapPath,
  type MapPin,
  type MapViewProps,
} from "./blocks/MapView.js";
export {
  PlaceList,
  PlaceMap,
  type PlaceListProps,
  type PlaceListRow,
  type PlaceMapFrame,
  type PlaceMapProps,
} from "./blocks/PlaceMap.js";
export { QuoteCard, type QuoteCardProps } from "./blocks/QuoteCard.js";
export {
  ScheduleList,
  type ScheduleGroup,
  type ScheduleItem,
  type ScheduleListProps,
} from "./blocks/ScheduleList.js";
export { StatTiles, type StatTile, type StatTilesProps } from "./blocks/StatTiles.js";
export { StepList, type Step, type StepListProps } from "./blocks/StepList.js";
export { TimelineList, type TimelineItem, type TimelineListProps } from "./blocks/TimelineList.js";
export { TrendChart, type TrendChartProps } from "./blocks/TrendChart.js";

/* Conversation lifecycle — what wraps an answer, before and after it lands. */
export { AttachmentRow, type AttachmentRowProps } from "./conversation/AttachmentRow.js";
export {
  ComparisonTable,
  type ComparisonCell,
  type ComparisonColumn,
  type ComparisonRow,
  type ComparisonTableProps,
} from "./conversation/ComparisonTable.js";
export {
  DigestCard,
  type DigestCardProps,
  type DigestGroup,
  type DigestItem,
} from "./conversation/DigestCard.js";
export { EmptyState, type EmptyStateProps } from "./conversation/EmptyState.js";
export { InlineToast, type InlineToastProps } from "./conversation/InlineToast.js";
export {
  TurnErrorCard,
  type TurnErrorCardProps,
  type TurnErrorAction,
} from "./conversation/TurnErrorCard.js";
export {
  RelatedFiles,
  type RelatedFileItem,
  type RelatedFilesProps,
} from "./conversation/RelatedFiles.js";
export { StreamingAnswer, type StreamingAnswerProps } from "./conversation/StreamingAnswer.js";
export {
  SuggestionChips,
  type SuggestionChipsProps,
  type SuggestionItem,
} from "./conversation/SuggestionChips.js";

/* Agent and corpus views — what a run looks like from outside it. */
export { AgentOrbit, type AgentOrbitProps, type OrbitAgent } from "./agents/AgentOrbit.js";
export { AgentRunCard, type AgentRunCardProps, type AgentRunTool } from "./agents/AgentRunCard.js";
export {
  GraphView,
  type GraphEdge,
  type GraphLegendItem,
  type GraphNode,
  type GraphViewProps,
} from "./agents/GraphView.js";
export {
  HATCH_GLYPH,
  LaneChart,
  type Lane,
  type LaneChartProps,
  type LaneLegendItem,
  type LaneSegment,
} from "./agents/LaneChart.js";

/* Chrome — the frame a screen is assembled inside. */
export { BottomSheet, type BottomSheetProps } from "./chrome/BottomSheet.js";
export {
  DiscButton,
  DiscRow,
  type DiscButtonProps,
  type DiscRowProps,
} from "./chrome/DiscButton.js";

/* The voice surface (#3692): one mic, one field, one colour language for
 * dictation and live conversation. Presentational; ui-react wires the state. */
export { VOICE_SKINS, type VoiceMotion, type VoiceSkin, type VoiceTone } from "./voice/tone.js";
export { VoiceMeter, type VoiceMeterMode, type VoiceMeterProps } from "./voice/VoiceMeter.js";
export { VoiceStateLabel, type VoiceStateLabelProps } from "./voice/VoiceStateLabel.js";
export { VoiceControlButton, type VoiceControlButtonProps } from "./voice/VoiceControlButton.js";
export {
  VoiceField,
  VoiceText,
  type VoiceFieldLabel,
  type VoiceFieldProps,
  type VoiceFieldShape,
  type VoiceTextProps,
} from "./voice/VoiceField.js";
export { MicButton, type MicButtonProps, type MicPhase } from "./voice/MicButton.js";
export { VoiceNotice, type VoiceNoticeAction, type VoiceNoticeProps } from "./voice/VoiceNotice.js";
export {
  StartCard,
  type StartCardNotice,
  type StartCardPersona,
  type StartCardProps,
} from "./voice/StartCard.js";
export {
  LiveServiceSettings,
  type LiveServiceOption,
  type LiveServiceSettingsProps,
  type LiveServiceStatus,
} from "./voice/LiveServiceSettings.js";
export {
  ConversationEndDivider,
  CutOffTag,
  SpokenMark,
  SpokenTurn,
  UncertainWord,
  UnplayedText,
  VoiceToolChip,
  type Speaker,
  type SpokenMarkProps,
  type SpokenTurnDetails,
  type SpokenTurnProps,
  type UncertainWordProps,
  type VoiceToolChipProps,
} from "./voice/SpokenTurn.js";
export {
  Composer,
  type ComposerProps,
  type ComposerRecall,
  type ComposerState,
} from "./chrome/Composer.js";
export { ComposerRow, type ComposerRowProps } from "./chrome/ComposerRow.js";
export {
  PendingFollowUps,
  followUpLabel,
  type PendingFollowUp,
  type PendingFollowUpsProps,
} from "./chrome/PendingFollowUps.js";
export {
  SessionStrip,
  WORKING_STATES,
  describeWorkingSession,
  type SessionStripProps,
  type WorkingSession,
  type WorkingSessionView,
  type WorkingState,
} from "./chrome/SessionStrip.js";
export { ModelPicker, type ModelPickerProps } from "./chrome/ModelPicker.js";
export {
  ChatProfileGroup,
  type ChatProfileFacts,
  type ChatProfileGroupProps,
} from "./chrome/ChatProfileGroup.js";
export {
  CHAT_POLICY_GLYPH,
  ChatPolicyPanel,
  PolicyDisc,
  chatPolicyName,
  chatPolicyTitle,
  type ChatPolicyPanelProps,
  type ChatPolicyState,
  type PolicyDiscProps,
} from "./chrome/ChatPolicy.js";
export { MessageBubble, type MessageBubbleProps } from "./chrome/MessageBubble.js";
export { ScreenBody, type ScreenBodyProps } from "./chrome/ScreenBody.js";
export { ScreenHeader, type ScreenHeaderProps } from "./chrome/ScreenHeader.js";
export { TabBar, type TabBarProps, type TabItem } from "./chrome/TabBar.js";

/* Desktop (D22). Same component files as mobile above them; only the frame and
 * the density change. `PhoneFrame` is deliberately NOT here — it is a device
 * mock for presenting screens, so it lives in `stories/` as furniture (D16). */
export {
  CommandPalette,
  type CommandPaletteProps,
  type PaletteGroup,
  type PaletteItem,
} from "./desktop/CommandPalette.js";
export { SideRail, type RailAct, type RailItem, type SideRailProps } from "./desktop/SideRail.js";
export { AskUserRankCard } from "./decisions/AskUserRankCard.js";
export type { AskUserRankCardProps, AskUserRankSubmission } from "./decisions/AskUserRankCard.js";

export { ScaleList } from "./decisions/AskUserListCard.js";
export type { ScaleListProps } from "./decisions/AskUserListCard.js";
export { RankList } from "./decisions/AskUserRankCard.js";
export type { RankListProps } from "./decisions/AskUserRankCard.js";

export { AskUserFormCard } from "./decisions/AskUserFormCard.js";
export type {
  AskUserFormCardProps,
  AskUserFormSubmission,
  FormNodeBase,
  FormNode,
  FormOption,
  FormAnswer,
  FormAnswers,
} from "./decisions/AskUserFormCard.js";

export { TrackMap, type TrackMapProps } from "./blocks/TrackMap.js";
export {
  RecordingRow,
  type RecordingRowProps,
  type RecordingRowState,
} from "./rows/RecordingRow.js";

export {
  Overlay,
  type OverlayProps,
  type OverlayVariant,
  type OverlayCloseReason,
} from "./chrome/Overlay.js";
export {
  StatusIndicator,
  type StatusIndicatorFact,
  type StatusIndicatorOperation,
  type StatusIndicatorProps,
  type StatusIndicatorState,
} from "./chrome/StatusIndicator.js";

export { IconButton, type IconButtonProps } from "./primitives/IconButton.js";
export { TextButton, type TextButtonProps } from "./primitives/TextButton.js";

export { StorageMap, type StorageMapItem, type StorageMapProps } from "./storage/StorageMap.js";

/* The image editors (#3983): the shared frame, and the markup editor's parts. */
export { ImageEditorFrame, type ImageEditorFrameProps } from "./images/ImageEditorFrame.js";
export {
  MarkupEditor,
  MARKUP_CLOSED,
  MARKUP_EDITOR_TITLE,
  type MarkupEditorProps,
} from "./images/MarkupEditor.js";
export { MarkupCanvas, type MarkupCanvasProps, type MarkupView } from "./images/MarkupCanvas.js";
export {
  MarkupToolbar,
  MARKUP_EMPTY_HINT,
  MARKUP_TOOLS,
  type MarkupToolbarProps,
} from "./images/MarkupToolbar.js";
export { MarkupNoteField, type MarkupNoteFieldProps } from "./images/MarkupNoteField.js";
export {
  MarkupResultCard,
  MarkupFallback,
  MARKUP_NOT_RENDERED,
  MARKUP_RECEIPT_NOTES,
  markupReceiptRows,
  type MarkupResultCardProps,
  type MarkupFallbackProps,
} from "./images/MarkupResultCard.js";
export {
  MARKUP_COLORS,
  MARKUP_MAX_BYTES,
  MARKUP_MAX_ZOOM,
  MARKUP_NOTE_MAX,
  MARKUP_SECOND_TOUCH_MS,
  MARKUP_WIDTHS,
  countMarks,
  describeCounts,
  exportMarkupPng,
  markupBytesLabel,
  markupNotes,
  markupSummary,
  overCapMessage,
  type ArrowMark,
  type EllipseMark,
  type Mark,
  type MarkupColor,
  type MarkupCounts,
  type MarkupExport,
  type MarkupPoint,
  type MarkupSize,
  type MarkupTool,
  type MarkupWidth,
  type PenMark,
  type TextMark,
} from "./images/markup.js";

/* GitHub objects: presentational, props and callbacks only (#3800). */
export { GitHubStateChip, type GitHubStateChipProps } from "./github/GitHubStateChip.js";
export { GitHubRef, type GitHubRefProps } from "./github/GitHubRef.js";
export {
  GitHubIdentity,
  GitHubParticipants,
  type GitHubIdentityProps,
  type GitHubParticipantsProps,
} from "./github/GitHubIdentity.js";
export { GitHubPullRequest, type GitHubPullRequestProps } from "./github/GitHubPullRequest.js";
export {
  GitHubIssue,
  GitHubWriteNotice,
  type GitHubIssueProps,
  type GitHubWriteNoticeProps,
} from "./github/GitHubIssue.js";
export {
  GitHubThread,
  type GitHubThreadItem,
  type GitHubThreadProps,
} from "./github/GitHubThread.js";
export { GitHubComment, type GitHubCommentProps } from "./github/GitHubComment.js";
export {
  GitHubReview,
  type GitHubReviewProps,
  type GitHubReviewState,
} from "./github/GitHubReview.js";
export { GitHubCommitRow, type GitHubCommitRowProps } from "./github/GitHubCommitRow.js";
export { GitHubMergeEvent, type GitHubMergeEventProps } from "./github/GitHubMergeEvent.js";
export {
  GitHubResultList,
  type GitHubResult,
  type GitHubResultListProps,
} from "./github/GitHubResultList.js";
export {
  GitHubDetailSection,
  type GitHubDetailSectionProps,
  type GitHubDetailState,
} from "./github/GitHubDetailSection.js";
export { githubHref, type GitHubPerson, type GitHubState } from "./github/shared.js";

/* Gmail: presentational, props and callbacks only (#4209, rulings G1–G5). */
export {
  GmailResultList,
  type GmailContentThread,
  type GmailResultListProps,
  type GmailStructuredThread,
} from "./google/GmailResultList.js";
export { GmailThread, type GmailThreadProps } from "./google/GmailThread.js";
export {
  GmailMessage,
  type GmailAttachment,
  type GmailBodyDetail,
  type GmailContentMessage,
  type GmailDetailState,
  type GmailMessageProps,
  type GmailStructuredMessage,
} from "./google/GmailMessage.js";
export { GmailLabels, type GmailLabelsProps } from "./google/GmailLabels.js";
/* Google's approval of a read, answered on the owner's card (#5208, ruling 8, D1–D7). */
export {
  GoogleReadApprovalCard,
  type GoogleReadAnswer,
  type GoogleReadApprovalCardProps,
  type GoogleReadClosure,
  type GoogleReadItem,
  type GoogleReadOperation,
  type GoogleReadRequest,
} from "./google/GoogleReadApprovalCard.js";
/* Google's reads answered without a card, and the chat's read grants (#5215). */
export {
  GoogleReadAnsweredLine,
  type GoogleReadAnsweredBy,
  type GoogleReadAnsweredEntry,
  type GoogleReadAnsweredLineProps,
  type GoogleReadGrantState,
} from "./google/GoogleReadAnsweredLine.js";
export {
  GoogleReadGrantList,
  type GoogleReadGrant,
  type GoogleReadGrantListProps,
} from "./google/GoogleReadGrantList.js";
/* Brain's warning before a Gmail result first reaches a model provider the owner has not confirmed (#5127). */
export {
  GoogleTrainingWarningCard,
  trainingRecipientName,
  type GoogleTrainingAnswer,
  type GoogleTrainingRecipientView,
  type GoogleTrainingWarningCardProps,
} from "./google/GoogleTrainingWarningCard.js";
/* Brain's card before a write puts a whole mail from the chat into the brain (#5126). */
export {
  GoogleNoteBodyCard,
  type GoogleNoteBodyAnswer,
  type GoogleNoteBodyCardProps,
} from "./google/GoogleNoteBodyCard.js";
export type { GmailDate, GmailFlags, GmailLabel, GmailSizeBucket } from "./google/shared.js";
/* The shared pure helper every Google component reveals hidden characters with (G4). */
export {
  invisibleSegments,
  revealInvisibles,
  type InvisibleSegment,
} from "./google/reveal-invisibles.js";
/* Gmail standing permissions: presentational, props and callbacks only (#4212). */
export { GoogleApprovalList, type GoogleApprovalListProps } from "./google/GoogleApprovalList.js";
export {
  GoogleAllowanceList,
  type GoogleAllowanceListProps,
} from "./google/GoogleAllowanceList.js";
export {
  GOOGLE_UNDO_WORDS,
  GoogleJournalCalls,
  googleOperationWords,
  type GoogleCallUndo,
  type GoogleJournalCall,
  type GoogleJournalCallsProps,
  type GoogleUndoReason,
} from "./google/GoogleJournalCalls.js";
export {
  GoogleUnknownChanges,
  googleUnknownCount,
  type GoogleUnknownChange,
  type GoogleUnknownChangesProps,
} from "./google/GoogleUnknownChanges.js";
export {
  GoogleUndoControl,
  GoogleUndoScope,
  type GoogleUndoControlProps,
  type GoogleUndoScopeProps,
} from "./google/GoogleUndoControl.js";
export {
  GOOGLE_OUTWARD_UNDO_NOTE,
  GoogleOutwardReceipt,
  type GoogleOutwardReceiptProps,
} from "./google/GoogleOutwardReceipt.js";
export {
  googleActionWords,
  type GoogleHostTime,
  type GoogleStandingAction,
} from "./google/shared.js";
/* Gmail approval cards: presentational, props and callbacks only (#4215, M1–M6). */
export {
  GoogleMailApprovalCard,
  type GoogleMailApprovalCardProps,
  type GoogleMailbox,
  type GoogleMailDraftSaveProps,
  type GoogleMailMessage,
  type GoogleMailModifyProps,
  type GoogleMailSendMessage,
  type GoogleMailSendProps,
  type GoogleMailTarget,
  type GoogleMailThread,
  type GoogleMailTrashProps,
  type GoogleQuotedOriginal,
  type GoogleRecipientMatch,
  type GoogleStandingOffers,
  type GoogleUndoUnavailable,
} from "./google/GoogleMailApprovalCard.js";
export {
  GOOGLE_SEND_RECIPIENT_REFUSAL,
  googleApprovalKeys,
  type GoogleEffect,
} from "./google/mail-approval.js";
/* A Google approval the app cannot read: raw input and Don't allow only (#5471). */
export {
  GoogleUnreadableApprovalCard,
  type GoogleUnreadableApprovalCardProps,
} from "./google/GoogleUnreadableApprovalCard.js";
/* Settings › Google: presentational, props and callbacks only; policy edits are proposals (#4218). */
export {
  GoogleSettingsSection,
  type GoogleSettingsSectionProps,
} from "./google/GoogleSettingsSection.js";
export {
  GooglePolicyControls,
  type GooglePolicyControlsProps,
} from "./google/GooglePolicyControls.js";
export {
  GoogleTrainingConfirmations,
  type GoogleTrainingConfirmationsProps,
} from "./google/GoogleTrainingConfirmations.js";
export {
  GoogleDisconnectFlow,
  type GoogleDisconnectFlowProps,
} from "./google/GoogleDisconnectFlow.js";
export {
  GOOGLE_SETTINGS_CLASS_MODES,
  type GoogleAccountView,
  type GoogleDisconnectAnswer,
  type GoogleDisconnectChoice,
  type GoogleDisconnectPreview,
  type GoogleEffectClassView,
  type GoogleEndpointView,
  type GoogleMarkedChatView,
  type GoogleOperationOverrideView,
  type GooglePolicyEdit,
  type GooglePolicyField,
  type GooglePolicyModesView,
  type GooglePolicyModeView,
  type GooglePolicyView,
  type GoogleRevocationView,
  type GoogleScopeView,
  type GoogleTrainingConfirmation,
  // Settings' recipient (a model or a voice provider): the warning card's model-only type (#5127) has the plain name.
  type GoogleTrainingRecipientView as GoogleTrainingConfirmationRecipientView,
} from "./google/google-settings.js";

/* Storage volumes: one gauge per capacity scope, and the cards that select one (#4542). */
export {
  CapacityGauge,
  type CapacityGaugeProps,
  type CapacityLevel,
} from "./storage/CapacityGauge.js";
export {
  VolumeCard,
  VolumeGroup,
  type VolumeCardProps,
  type VolumeGroupItem,
  type VolumeGroupProps,
  type VolumeStatus,
} from "./storage/VolumeCard.js";
export {
  capacityDrawable,
  capacitySegments,
  percentLabel,
  thresholdsValid,
  tickLayout,
  type CapacityFigures,
  type CapacitySegment,
  type CapacitySegmentKind,
  type CapacityThresholds,
  type TickLayout,
} from "./storage/capacity-geometry.js";
/* Storage history (#4543): the available-space chart, its event legend and a sparkline. */
export { HistoryChart, SCENARIO_DASH, type HistoryChartProps } from "./storage/HistoryChart.js";
export { EventList, type EventListProps } from "./storage/EventList.js";
export { Sparkline, type SparklineProps } from "./storage/Sparkline.js";
export {
  projectionReasonText,
  type HistoryEvidenceReason,
  type HistoryMarker,
  type HistoryPoint,
  type HistoryScenario,
  type HistoryScenarioWindow,
  type HistoryThresholds,
} from "./storage/history-geometry.js";
/* Storage breakdown: ownership by tint, edge and label, legend and rows (#4544). */
export { type StorageOwner } from "./storage/storage-geometry.js";
export {
  StorageMapLegend,
  type StorageMapLegendOwner,
  type StorageMapLegendProps,
} from "./storage/StorageMapLegend.js";
export {
  StorageConsumerList,
  type StorageConsumerListProps,
  type StorageSortDirection,
  type StorageSortKey,
} from "./storage/StorageConsumerList.js";
export {
  StorageConsumerRow,
  StorageFilterRow,
  type StorageConsumerRowProps,
  type StorageFilterRowProps,
} from "./storage/StorageConsumerRow.js";
export {
  StorageSelectionBar,
  type StorageSelectionBarProps,
} from "./storage/StorageSelectionBar.js";
export {
  StorageBreadcrumb,
  type StorageBreadcrumbProps,
  type StorageCrumb,
} from "./storage/StorageBreadcrumb.js";
export { StorageSummaryRow, type StorageSummaryRowProps } from "./storage/StorageSummaryRow.js";
export {
  STORAGE_PARTIAL_REASON,
  storageUnknownReason,
  type StorageEligibility,
  type StorageGitFacet,
} from "./storage/storage-copy.js";
/* Storage maintenance tools: one row per owner-supported tool, and the list
 * with its single footnote (#4545). */
export { ToolList, ToolRow, type ToolListProps, type ToolRowProps } from "./storage/ToolRow.js";
export {
  type ToolChange,
  type ToolHeadroom,
  type ToolHeadroomFigure,
  type ToolNotMeasuredReason,
  type ToolOutcomeCounts,
  type ToolRunState,
} from "./storage/tool-row-model.js";
