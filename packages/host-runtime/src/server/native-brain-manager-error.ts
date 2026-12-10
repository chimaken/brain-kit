/** Lightweight error type for the native brain manager protocol; no zod or runtime deps. */
export type NativeManagerErrorCode =
  | "unsupported"
  | "capacity"
  | "unavailable"
  | "unknown"
  | "released"
  | "invalid";

export class NativeBrainManagerError extends Error {
  constructor(
    readonly code: NativeManagerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NativeBrainManagerError";
  }
}
