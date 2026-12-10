/**
 * A video clip as a Gemini image reference (#5790).
 *
 * Google's image-generation guide ("Video-to-image generation", read
 * 2026-12-10) lists Nano Banana 3, Nano Banana 2.1, 3.1 Flash Image and 3.1
 * Flash Lite Image, with a `{"type": "video", "uri", "mime_type"}` block for a
 * Files API upload. An inline `data` block works too: checked live on
 * 2026-12-10 with a 3 s WebM on Nano Banana 3, recorded on #5790.
 *
 * A small clip goes inline. A larger one is uploaded through the Files API
 * (a resumable start, then the bytes), polled until Google has processed it,
 * sent by its URI, and deleted once the call is over, so nothing this module
 * uploaded outlives the call. The requests are the ones the Gemini SDK sends,
 * which the host's provider relay recognises for a worker without the key
 * (#2738).
 */

import { fetchBounded } from "@schlessera/brain-common/internal/bounded-http";

import { ImageProviderError, type ImageInput } from "./types.js";

/** The video files `--ref` takes, by extension. */
export const VIDEO_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

/**
 * The largest clip sent inline. Base64 grows it by a third, and an inline
 * request stays well under the API's 20 MB request ceiling.
 */
export const INLINE_VIDEO_MAX_BYTES = 12 * 1024 * 1024;

/** Bounds on the Files API steps, and how long Google may take to process a clip. */
export const VIDEO_UPLOAD_LIMITS = {
  stepTimeoutMs: 120_000,
  maxBytes: 1024 * 1024,
  processingTimeoutMs: 300_000,
  pollIntervalMs: 2_000,
};

export const isVideo = (input: ImageInput) => input.mime.startsWith("video/");

interface GeminiFile {
  name?: string;
  uri?: string;
  state?: string;
}

/** A clip uploaded for one call: its URI to send, and the way to delete it. */
export interface UploadedVideo {
  uri: string;
  remove: () => Promise<void>;
}

function fail(message: string): never {
  throw new ImageProviderError(`Gemini Files: ${message}`, { retryable: true });
}

/**
 * Upload `video` through the Files API and wait until it is ACTIVE. On any
 * failure after the upload, the file is deleted before the error surfaces.
 */
export async function uploadVideo(
  video: ImageInput,
  baseUrl: string,
  apiKey: string,
  send: typeof fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<UploadedVideo> {
  const step = (url: string, init: RequestInit) =>
    fetchBounded(url, init, {
      timeoutMs: VIDEO_UPLOAD_LIMITS.stepTimeoutMs,
      maxBytes: VIDEO_UPLOAD_LIMITS.maxBytes,
      fetch: send,
      what: "Gemini Files response",
    });
  const json = (body: Uint8Array) => JSON.parse(new TextDecoder().decode(body)) as unknown;

  const start = await step(`${new URL(baseUrl).origin}/upload/v1beta/files`, {
    method: "POST",
    headers: {
      "x-goog-api-key": apiKey,
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(video.data.byteLength),
      "X-Goog-Upload-Header-Content-Type": video.mime,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ file: { display_name: video.label ?? "brain-image-reference" } }),
  });
  const uploadUrl = start.headers.get("x-goog-upload-url");
  if (!start.ok || !uploadUrl) fail(`the upload did not start (${start.status})`);

  const uploaded = await step(uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Command": "upload, finalize",
      "X-Goog-Upload-Offset": "0",
      "Content-Length": String(video.data.byteLength),
    },
    body: new Blob([new Uint8Array(video.data)], { type: video.mime }),
  });
  if (!uploaded.ok) fail(`the upload failed (${uploaded.status})`);
  let file = ((json(uploaded.body) as { file?: GeminiFile }).file ?? {}) as GeminiFile;
  const name = file.name;
  if (!name || !/^files\/[a-z0-9-]{1,64}$/.test(name)) fail("the upload returned no file name");

  const remove = async () => {
    try {
      await step(`${baseUrl}/${name}`, { method: "DELETE", headers: { "x-goog-api-key": apiKey } });
    } catch {
      // Google deletes an uploaded file by itself after 48 hours.
    }
  };
  try {
    const deadline = Date.now() + VIDEO_UPLOAD_LIMITS.processingTimeoutMs;
    while (file.state === "PROCESSING") {
      if (Date.now() > deadline) fail(`${name} was still processing after 5 minutes`);
      await sleep(VIDEO_UPLOAD_LIMITS.pollIntervalMs);
      const polled = await step(`${baseUrl}/${name}`, { headers: { "x-goog-api-key": apiKey } });
      if (!polled.ok) fail(`reading ${name} failed (${polled.status})`);
      file = json(polled.body) as GeminiFile;
    }
    if (file.state !== "ACTIVE" || !file.uri) fail(`${name} did not become ACTIVE (${file.state})`);
    return { uri: file.uri, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
