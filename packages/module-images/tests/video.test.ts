/**
 * Video references (#5790): the Files API lifecycle a large clip goes
 * through, and where a clip is sent inline instead.
 */
import { afterEach, describe, expect, test } from "bun:test";

import { geminiProvider } from "../src/providers/gemini";
import { openaiProvider } from "../src/providers/openai";
import { route } from "../src/routing";
import { availableModels } from "../src/providers/index";
import { configSchema } from "../src/module";
import type { ImageInput } from "../src/types";
import { INLINE_VIDEO_MAX_BYTES, uploadVideo } from "../src/video";

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const UPLOAD = "https://generativelanguage.googleapis.com/upload/v1beta/files";
const SESSION = `${UPLOAD}?upload_id=ithaca-1`;
const PNG_B64 = Buffer.from("fake-png-bytes").toString("base64");
const clip = (bytes: number, mime = "video/webm"): ImageInput => ({
  data: new Uint8Array(bytes),
  mime,
  label: "harbour.webm",
});

interface Call {
  method: string;
  url: string;
  headers: Headers;
}

/** A Files API and Interactions stand-in that records every request. */
function files(states: string[] = ["PROCESSING", "ACTIVE"], opts: { noUploadUrl?: boolean } = {}) {
  const calls: Call[] = [];
  let polls = 0;
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: new Headers(init?.headers) });
    if (url === UPLOAD) {
      return new Response("{}", {
        headers: opts.noUploadUrl ? {} : { "x-goog-upload-url": SESSION },
      });
    }
    if (url === SESSION) {
      return Response.json({ file: { name: "files/harbour1", state: states[0] } });
    }
    if (url === `${BASE}/files/harbour1` && method === "GET") {
      polls = Math.min(polls + 1, states.length - 1);
      return Response.json({
        name: "files/harbour1",
        state: states[polls],
        uri: `${BASE}/files/harbour1`,
      });
    }
    if (url === `${BASE}/files/harbour1` && method === "DELETE") return Response.json({});
    if (url === `${BASE}/interactions`) {
      return Response.json({
        steps: [
          {
            type: "model_output",
            content: [{ type: "image", data: PNG_B64, mime_type: "image/png" }],
          },
        ],
      });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
  return { calls, send };
}

const noWait = async () => {};

describe("uploadVideo: the Files API lifecycle (#5790)", () => {
  test("starts a resumable upload, sends the bytes, waits for ACTIVE and can delete", async () => {
    const { calls, send } = files();
    const uploaded = await uploadVideo(clip(64), BASE, "k", send, noWait);
    expect(uploaded.uri).toBe(`${BASE}/files/harbour1`);
    expect(calls[0], "VIDEO_UPLOAD_START").toMatchObject({ method: "POST", url: UPLOAD });
    expect(calls[0].headers.get("x-goog-upload-protocol")).toBe("resumable");
    expect(calls[0].headers.get("x-goog-upload-command")).toBe("start");
    expect(calls[0].headers.get("x-goog-upload-header-content-type")).toBe("video/webm");
    expect(calls[0].headers.get("x-goog-upload-header-content-length")).toBe("64");
    expect(calls[1]).toMatchObject({ method: "POST", url: SESSION });
    expect(calls[1].headers.get("x-goog-upload-command")).toBe("upload, finalize");
    expect(calls[2], "VIDEO_UPLOAD_POLLED").toMatchObject({
      method: "GET",
      url: `${BASE}/files/harbour1`,
    });
    await uploaded.remove();
    expect(calls.at(-1), "VIDEO_UPLOAD_DELETED").toMatchObject({
      method: "DELETE",
      url: `${BASE}/files/harbour1`,
    });
  });

  test("a clip that fails processing is deleted before the error surfaces", async () => {
    const { calls, send } = files(["PROCESSING", "FAILED"]);
    await expect(uploadVideo(clip(64), BASE, "k", send, noWait)).rejects.toThrow(
      /did not become ACTIVE \(FAILED\)/,
    );
    expect(calls.at(-1), "VIDEO_FAILED_DELETED").toMatchObject({ method: "DELETE" });
  });

  test("an upload that does not start is an error, with nothing to delete", async () => {
    const { calls, send } = files(undefined, { noUploadUrl: true });
    await expect(uploadVideo(clip(64), BASE, "k", send, noWait)).rejects.toThrow(/did not start/);
    expect(calls).toHaveLength(1);
  });
});

describe("gemini provider — video references (#5790)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const NB3 = "gemini-nano-banana-3";
  const interaction = (calls: Call[]) => calls.find((c) => c.url.endsWith("/interactions"));
  let bodies: string[] = [];
  const install = (stand: ReturnType<typeof files>) => {
    bodies = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith("/interactions")) bodies.push(init?.body as string);
      return stand.send(input, init);
    }) as typeof fetch;
    return stand.calls;
  };

  test("a small clip goes inline as a video block", async () => {
    const calls = install(files());
    await geminiProvider.generate(NB3, { prompt: "a poster of this", references: [clip(32)] }, "k");
    expect(
      calls.map((c) => c.url),
      "VIDEO_INLINE_NO_UPLOAD",
    ).toEqual([`${BASE}/interactions`]);
    expect(JSON.parse(bodies[0]).input[1], "VIDEO_INLINE_BLOCK").toEqual({
      type: "video",
      mime_type: "video/webm",
      data: Buffer.from(new Uint8Array(32)).toString("base64"),
    });
  });

  test("a large clip is uploaded, sent by URI, and deleted after the call", async () => {
    const calls = install(files());
    await geminiProvider.generate(
      NB3,
      { prompt: "a poster of this", references: [clip(INLINE_VIDEO_MAX_BYTES + 1, "video/mp4")] },
      "k",
    );
    expect(JSON.parse(bodies[0]).input[1], "VIDEO_UPLOADED_BLOCK").toEqual({
      type: "video",
      mime_type: "video/mp4",
      uri: `${BASE}/files/harbour1`,
    });
    const order = calls.map(
      (c) => `${c.method} ${c.url.replace(BASE, "").replace(UPLOAD, "upload")}`,
    );
    expect(order.indexOf(`POST /interactions`)).toBeLessThan(
      order.lastIndexOf(`DELETE /files/harbour1`),
    );
    expect(order.at(-1), "VIDEO_DELETED_AFTER_CALL").toBe("DELETE /files/harbour1");
    expect(interaction(calls)).toBeDefined();
  });

  test("a clip on Pro, with SVG or with a mask, and on OpenAI, is refused before any request", async () => {
    for (const [model, req, why] of [
      ["gemini-3-pro-image", { prompt: "x", references: [clip(8)] }, /takes no video reference/],
      [
        NB3,
        { prompt: "x", references: [clip(8)], format: "svg" },
        /takes no mask, markup, SVG or upscale/,
      ],
    ] as const) {
      const calls = install(files());
      await expect(
        geminiProvider.generate(model, req, "k"),
        `VIDEO_REFUSED_${model}`,
      ).rejects.toThrow(why);
      expect(calls).toHaveLength(0);
    }
    await expect(
      openaiProvider.generate(
        "gpt-image-2.6-sunburst",
        { prompt: "x", references: [clip(8)] },
        "k",
      ),
    ).rejects.toThrow(/takes no video reference/);
  });
});

describe("routing a video reference (#5790)", () => {
  const ALL = availableModels(configSchema.parse({}), {
    OPENAI_API_KEY: "x",
    GEMINI_API_KEY: "y",
  } as NodeJS.ProcessEnv);
  const reason = (d: ReturnType<typeof route>) => {
    expect(d.kind).toBe("impossible");
    return (d as { reason: string }).reason;
  };

  test("a clip goes to Nano Banana 3 and is refused on models without video", () => {
    const d = route({ request: { prompt: "x", references: [clip(8)] }, available: ALL });
    expect(d.kind).toBe("resolved");
    expect((d as { model: { id: string } }).model.id, "ROUTE_VIDEO_NB3").toBe(
      "gemini-nano-banana-3",
    );
    for (const pinned of ["gpt-image-2.6-sunburst", "gemini-3-pro-image"]) {
      expect(
        reason(
          route({
            request: { prompt: "x", references: [clip(8)] },
            available: ALL,
            pinnedModel: pinned,
          }),
        ),
        `ROUTE_VIDEO_REFUSED_${pinned}`,
      ).toContain(`${pinned} does not`);
    }
    expect(
      reason(
        route({
          request: { prompt: "x", references: [clip(8)], mask: clip(8, "image/png") },
          available: ALL,
        }),
      ),
    ).toContain("takes no mask, markup or SVG");
  });
});
