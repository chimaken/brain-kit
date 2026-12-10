/**
 * First-party implementation sharing for brain-kit packages. Not a supported
 * API: no compatibility guarantee, and consumers must use the same lockstep
 * version. See docs/decisions/public-export-boundary.md.
 */
export { mapViewBounds } from "./blocks/MapView.js";
export {
  watchCloseRequests,
  type CloseRequestOptions,
  type CloseRequestWatch,
} from "./internal/close-request.js";
export {
  LIGHT_TOKENS,
  PRINT_TOKENS,
  TOKENS,
  canvas,
  printThemeCss,
  type TokenName,
} from "./tokens.js";
export {
  TranscriptQualifiers,
  TranscriptSymbols,
  TranscriptReadingScope,
  type TranscriptQualifiersProps,
} from "./conversation/TranscriptQualifiers.js";
export { guardApprovalActivation } from "./internal/approval-activation.js";
export { googleReadCardName, googleReadSettledName } from "./google/GoogleReadApprovalCard.js";
export { networkAllowKeyChoice } from "./decisions/NetworkApprovalCard.js";
