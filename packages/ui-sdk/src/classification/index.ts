/**
 * Classification of what the model typed (D42): the deterministic detector,
 * the question catalogue, and the request/answer plumbing. Importable by
 * the server, which owns the transport, and by tests. No network here.
 */

export { detectCandidates } from "./detect.js";

export {
  CANDIDATE_KINDS,
  CATALOGUE_BLOCK_KINDS,
  questionsFor,
  thresholdOf,
  transformCandidate,
  type ClassificationAnswers,
} from "./catalogue.js";

export {
  applyClassification,
  observeClassification,
  planClassification,
  type ClassificationPlan,
  type ClassificationRequest,
  type QuestionObservation,
} from "./request.js";
