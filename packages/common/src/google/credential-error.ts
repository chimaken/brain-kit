/** Shared by the token session and MCP transport without importing token-file runtime dependencies. */
export class GoogleTokenError extends Error {
  constructor(readonly reason: string) {
    super(`The Google credential is unavailable (${reason}).`);
    this.name = "GoogleTokenError";
  }
}
