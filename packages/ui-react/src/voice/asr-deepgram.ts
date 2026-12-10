// Deepgram streaming ASR client.
// Captures mic audio with MediaRecorder (Opus) and pipes it to Deepgram's
// streaming endpoint via WebSocket. The full connect URL (base params + domain
// keyterms) and a short-lived token are minted server-side and injected here;
// this client just opens the socket and emits partial + final transcript
// events. Implements the @schlessera/brain-ui-sdk AsrClient surface.

import { speechError } from "./dictation-failure.js";
import type { AsrClient } from "@schlessera/brain-ui-sdk/client";
import type { AsrEvent } from "@schlessera/brain-ui-sdk/protocol";

/** How long the socket may take to open before the take fails (#5264), as for Gemini. */
const DEEPGRAM_HANDSHAKE_MS = 10_000;
/**
 * Audio held while the socket opens (#5264). The handshake deadline keeps it
 * far below this; a recorder that outruns it fails the take rather than drop
 * the head of a stream every later chunk depends on.
 */
const DEEPGRAM_PENDING_BYTES = 1_000_000;

interface DeepgramClientOptions {
  /** Full Deepgram streaming WS URL (base params + keyterms), from the server. */
  url: string;
  /** Short-lived Deepgram token, from the server. */
  token: string;
  onEvent: (evt: AsrEvent) => void;
  onAudioLevel?: (level: number) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;
}

export class DeepgramClient implements AsrClient {
  private ws: WebSocket | null = null;
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private levelRaf: number | null = null;
  private opts: DeepgramClientOptions;
  // Audio chunks captured before the Deepgram socket opens. The recorder starts
  // as soon as the mic is granted; this holds the head of the utterance until
  // it can be flushed on ws.onopen.
  private pending: Blob[] = [];
  private pendingBytes = 0;
  private handshake: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private drainResolve: (() => void) | null = null;
  private recorderStopResolve: (() => void) | null = null;

  constructor(opts: DeepgramClientOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      },
    });
    // Stopped while the mic permission was resolving? Release the freshly
    // granted stream now — otherwise it stays live with no reference left to
    // stop it (cleanup() already ran before the stream existed).
    if (this.closed) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.stream = stream;

    this.startAudioLevelMeter(this.stream);

    // Record from the moment the mic is live — chunks buffer in `pending` until
    // the socket opens, so connect latency doesn't eat the first words.
    this.startRecorder();

    if (this.closed) return;

    // Credentials ride the sec-websocket-protocol header — the browser can't
    // set Authorization on a WebSocket. The scheme word must match the
    // credential TYPE: `bearer` for the short-lived /v1/auth/grant token the
    // server mints, `token` for a raw API key. Sending a grant token as
    // `token` fails the handshake outright (no 101, close 1002), which reads
    // as "the mic sheet opens and immediately closes".
    this.ws = new WebSocket(this.opts.url, ["bearer", this.opts.token]);
    this.handshake = setTimeout(
      () => this.fail(speechError("Deepgram handshake timed out", "network")),
      DEEPGRAM_HANDSHAKE_MS,
    );

    this.ws.onopen = () => {
      this.clearHandshake();
      this.flushPending();
    };

    this.ws.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        this.handleDeepgramMessage(data);
      } catch (err) {
        this.opts.onError?.(err instanceof Error ? err : new Error("Bad Deepgram message"));
      }
    };

    this.ws.onerror = () => {
      this.opts.onError?.(speechError("Deepgram socket error", "network"));
    };

    this.ws.onclose = () => {
      this.cleanup();
      if (!this.closed) this.opts.onClose?.();
    };
  }

  private startRecorder() {
    if (!this.stream) return;
    const mimeType = pickOpusMime();
    this.recorder = new MediaRecorder(this.stream, {
      mimeType,
      audioBitsPerSecond: 32000,
    });
    this.recorder.ondataavailable = (evt) => {
      if (evt.data.size === 0) return;
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.flushPending();
        this.ws.send(evt.data);
      } else if (this.pendingBytes + evt.data.size > DEEPGRAM_PENDING_BYTES) {
        this.fail(speechError("Deepgram connection is too slow", "network"));
      } else {
        this.pending.push(evt.data);
        this.pendingBytes += evt.data.size;
      }
    };
    // The browser ending the recording on its own (#5264): nothing more is captured.
    this.recorder.onerror = () => this.fail(speechError("Recording failed", "audio-capture"));
    // 250ms chunks — small enough to feel live, big enough to be Opus-frame-aligned
    this.recorder.start(250);
  }

  private flushPending() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const chunk of this.pending) this.ws.send(chunk);
    this.pending = [];
    this.pendingBytes = 0;
  }

  private clearHandshake() {
    if (this.handshake !== null) clearTimeout(this.handshake);
    this.handshake = null;
  }

  /** The take cannot go on: say why, release everything, and end it as a closed socket would. */
  private fail(err: Error) {
    if (this.closed) return;
    this.closed = true;
    this.opts.onError?.(err);
    this.cleanup();
    this.opts.onClose?.();
  }

  private handleDeepgramMessage(data: any) {
    if (data.type === "Results") {
      const alt = data.channel?.alternatives?.[0];
      const transcript: string = alt?.transcript ?? "";
      if (data.is_final) {
        if (transcript) {
          this.opts.onEvent({
            type: "final",
            text: transcript,
            endsTurn: !!data.speech_final,
          });
        }
        // If we are draining, this final settles the wait — but allow more
        // arrivals up to the deadline. We resolve on Metadata or timeout.
      } else if (transcript) {
        this.opts.onEvent({ type: "partial", text: transcript });
      }
      return;
    }
    if (data.type === "UtteranceEnd") {
      this.opts.onEvent({ type: "final", text: "", endsTurn: true });
      return;
    }
    if (data.type === "Metadata") {
      // Final summary — Deepgram sends this when the stream is closing.
      this.drainResolve?.();
      this.drainResolve = null;
      return;
    }
  }

  private startAudioLevelMeter(stream: MediaStream) {
    if (!this.opts.onAudioLevel) return;
    try {
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      this.audioContext = ctx;
      this.analyser = analyser;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!this.analyser) return;
        this.analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        this.opts.onAudioLevel?.(Math.min(1, rms * 4));
        this.levelRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (err) {
      console.warn("[voice] Audio level meter failed:", err);
    }
  }

  stop() {
    this.closed = true;
    this.cleanup();
  }

  // Graceful stop: awaits MediaRecorder's final audio chunk, tells Deepgram to
  // flush any buffered audio, waits for the remaining final results or socket
  // close, then cleans up. Use this for "Done" — it preserves the tail of an
  // utterance that hasn't been finalized yet.
  async drainAndStop(maxWaitMs = 2000): Promise<void> {
    this.closed = true;
    const deadline = Date.now() + maxWaitMs;
    const remainingMs = () => Math.max(0, deadline - Date.now());
    const recorder = this.recorder;
    if (recorder && recorder.state === "recording") {
      // MediaRecorder emits its final `dataavailable` asynchronously before
      // `stop`. Wait for `stop` (bounded by a short safety cap) whenever the
      // recorder exposes a stop-event surface (`onstop` or `addEventListener`,
      // always present on native browser MediaRecorder) so tail audio is
      // captured before Finalize/CloseStream without stalling minimal fakes
      // that implement no event surface (#5143).
      const supportsStopEvent =
        Reflect.has(recorder, "onstop") || typeof recorder.addEventListener === "function";
      if (supportsStopEvent) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const prevOnStop = recorder.onstop;
          const prevOnError = recorder.onerror;
          const hasListeners = typeof recorder.addEventListener === "function";
          const onEvent = () => done();
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (this.recorderStopResolve === done) this.recorderStopResolve = null;
            recorder.onstop = prevOnStop;
            recorder.onerror = prevOnError;
            if (hasListeners) {
              recorder.removeEventListener?.("stop", onEvent);
              recorder.removeEventListener?.("error", onEvent);
            }
            resolve();
          };
          this.recorderStopResolve = done;
          const timer = setTimeout(done, Math.min(remainingMs(), 500));
          recorder.onstop = function (this: MediaRecorder, ev: Event) {
            prevOnStop?.call(this, ev);
            done();
          };
          recorder.onerror = function (this: MediaRecorder, ev: ErrorEvent) {
            prevOnError?.call(this, ev);
            done();
          };
          if (hasListeners) {
            recorder.addEventListener("stop", onEvent, { once: true });
            recorder.addEventListener("error", onEvent, { once: true });
          }
          try {
            recorder.stop();
          } catch {
            done();
          }
        });
      } else {
        try {
          recorder.stop();
        } catch {
          /* the recorder stopped already */
        }
      }
    }
    // If the socket is still connecting, give it a moment to open so the
    // buffered head of the utterance can still be delivered and transcribed.
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) {
      const waitMs = remainingMs();
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          const settle = () => {
            clearTimeout(timer);
            resolve();
          };
          this.ws!.addEventListener("open", settle, { once: true });
          this.ws!.addEventListener("close", settle, { once: true });
        });
      }
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.cleanup();
      return;
    }
    this.flushPending();
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (this.drainResolve === finish) this.drainResolve = null;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, remainingMs());
      this.drainResolve = finish;
      try {
        // Finalize emits final results for buffered audio without closing.
        this.ws!.send(JSON.stringify({ type: "Finalize" }));
        // CloseStream then triggers a final Metadata message and closes.
        this.ws!.send(JSON.stringify({ type: "CloseStream" }));
      } catch {
        finish();
      }
    });
    this.cleanup();
  }

  private cleanup() {
    this.clearHandshake();
    const resolveRecorderStop = this.recorderStopResolve;
    this.recorderStopResolve = null;
    resolveRecorderStop?.();
    const resolveDrain = this.drainResolve;
    this.drainResolve = null;
    resolveDrain?.();
    if (this.levelRaf !== null) {
      cancelAnimationFrame(this.levelRaf);
      this.levelRaf = null;
    }
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      // Whatever it still delivers belongs to no take (#5264).
      recorder.ondataavailable = null;
      recorder.onerror = null;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch {
          /* the recorder stopped already */
        }
      }
    }
    this.pending = [];
    this.pendingBytes = 0;
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    this.analyser = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      // Nothing it says after this reaches the take (#5264): no late result,
      // error or close, as for Gemini's socket.
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState <= WebSocket.OPEN) {
        try {
          // Send Deepgram's CloseStream control message before closing
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "CloseStream" }));
          }
          ws.close();
        } catch {
          /* a socket that cannot close is closing already */
        }
      }
    }
  }
}

function pickOpusMime(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm"];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c)) {
      return c;
    }
  }
  return "audio/webm";
}
