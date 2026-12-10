/** Brain's training warning (#5127): the model providers a Gmail result would reach, on the Odysseus fixture account. */
import type { GoogleTrainingRecipientView } from "../src/google/GoogleTrainingWarningCard.js";

/** The fixture's Google account. */
export const trainingAccount = "odysseus@example.com";

/** Claude on the owner's subscription, at Anthropic's own address. */
export const claudeSubscription: GoogleTrainingRecipientView = { backend: "claude", vendor: "anthropic", origin: "https://api.anthropic.com", billing: "subscription" };

/** Pi with an API key, at OpenAI's own address. */
export const piOpenAiKey: GoogleTrainingRecipientView = { backend: "pi", vendor: "openai", origin: "https://api.openai.com", billing: "api" };

/** A gateway Brain does not know, with a long address and no billing it could classify: the card names its host. */
export const piGateway: GoogleTrainingRecipientView = { backend: "pi", vendor: null, origin: "https://inference-gateway.harbour-of-phorcys.ithaca.example:8443", billing: "unknown" };
