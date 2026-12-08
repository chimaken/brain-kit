/**
 * Every provider call is sent and read within one deadline and one byte cap
 * (#5252): a provider that stops sending mid-answer, or sends far more than
 * any image answer can be, fails the call instead of hanging it or filling
 * memory. Both bounds sit well above a real answer.
 */
import {
  BodyTooLargeError,
  DeadlineExceededError,
  fetchBounded,
  type BoundedResponse,
} from "@schlessera/brain-common/internal/bounded-http";

import { ImageProviderError } from "../types.js";

/** The bounds `providerCall` applies. Mutable only so tests can shorten them. */
export const PROVIDER_RESPONSE_LIMITS = {
  /** Generation at the highest quality takes minutes; ten leave room for a GIF or an SVG. */
  timeoutMs: 10 * 60_000,
  /**
   * Above the largest answer an image API can give: ten 3840x2160 RGBA
   * images, uncompressed and base64 encoded, are about 442 MB.
   */
  maxBytes: 512 * 1024 * 1024,
};

/** Send `init` to `url` through `send` and read the whole answer within the limits. */
export async function providerCall(
  provider: "OpenAI" | "Gemini",
  send: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<BoundedResponse> {
  try {
    return await fetchBounded(url, init, {
      ...PROVIDER_RESPONSE_LIMITS,
      fetch: send,
      what: "response",
    });
  } catch (error) {
    // A late answer is worth asking for again; an oversized one will be oversized again.
    if (error instanceof DeadlineExceededError)
      throw new ImageProviderError(`${provider}: ${error.message}`, { retryable: true });
    if (error instanceof BodyTooLargeError)
      throw new ImageProviderError(`${provider}: ${error.message}`, { retryable: false });
    throw error;
  }
}

/** The answer's body parsed as JSON; throws on a body that is not JSON. */
export function jsonBody(response: BoundedResponse): unknown {
  return JSON.parse(new TextDecoder().decode(response.body));
}
