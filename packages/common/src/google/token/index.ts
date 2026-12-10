/**
 * The Google token file and the access tokens it yields (#4206; plan
 * [`docs/plans/google-workspace.md`](../../../../../docs/plans/google-workspace.md)
 * §8 and §10): the encrypted envelope, the atomic file read and write, one
 * OAuth refresh, and the in-memory session the MCP transport asks for a
 * token. The host's credential (`@schlessera/brain-ui-server`) reads the
 * file in `BRAIN_UI_GOOGLE_HOME`; the standalone CLI (#4208) writes and
 * reads the same file in its own home.
 *
 * Internal to brain-kit, Bun and Node only (`node:crypto`, `node:fs`):
 * reached through `@schlessera/brain-common/internal/google-token`, with no
 * compatibility promise.
 */
export {
  GOOGLE_GMAIL_WRITE_SCOPE,
  GOOGLE_TOKEN_FILE,
  GOOGLE_TOKEN_KDF,
  GOOGLE_TOKEN_KEY_MIN_LENGTH,
  googleTokenKeyProblem,
  googleTokenRecordSchema,
  openGoogleToken,
  sealGoogleToken,
  openGoogleEnvelope,
  sealGoogleEnvelope,
  type GoogleTokenKeyProblem,
  type GoogleTokenOpened,
  type GoogleTokenOpenFailure,
  type GoogleTokenRecord,
} from "./envelope.js";
export {
  createGoogleTokenReader,
  GOOGLE_TOKEN_FILE_MAX_BYTES,
  readGoogleTokenFile,
  writeGoogleTokenFile,
  type GoogleTokenRead,
  type GoogleTokenReader,
  type GoogleTokenReadFailure,
} from "./file.js";
export {
  GOOGLE_OAUTH_ERRORS,
  GOOGLE_REFRESH_FAILURES,
  GOOGLE_REFRESH_TIMEOUT_MS,
  GOOGLE_TOKEN_ENDPOINT,
  refreshGoogleAccessToken,
  type GoogleRefreshed,
  type GoogleRefreshFailure,
  type GoogleRefreshOptions,
  type GoogleTokenFetch,
} from "./refresh.js";
export {
  createGoogleTokenSession,
  GOOGLE_REFRESH_MARGIN_MS,
  GoogleTokenError,
  type GoogleTokenEvent,
  type GoogleTokenSession,
  type GoogleTokenSessionOptions,
} from "./session.js";
export {
  GOOGLE_CONNECTING_MARKER,
  GOOGLE_GENERATION_FILE,
  googleConnectIncomplete,
  readGoogleGeneration,
} from "./generation.js";
export {
  GOOGLE_MANUAL_REVOKE_URL,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_REVOKE_TIMEOUT_MS,
  revokeGoogleGrant,
  type GoogleRevoked,
  type GoogleRevokeFailure,
  type GoogleRevokeOptions,
} from "./revoke.js";
export {
  GOOGLE_REVOCATION_FILE,
  googleGrantDigest,
  readGoogleRevocation,
  removeGoogleRevocation,
  writeGoogleRevocation,
  type GoogleRevocation,
  type GoogleRevocationRead,
} from "./revocation.js";
export {
  GOOGLE_DISCONNECT_FILE,
  readGoogleDisconnectIntent,
  removeGoogleDisconnectIntent,
  writeGoogleDisconnectIntent,
  type GoogleDisconnectIntent,
  type GoogleDisconnectIntentRead,
} from "./disconnect-intent.js";
export {
  GOOGLE_HOME_FILES,
  GOOGLE_PENDING_FILE,
  googleHomePurgeNames,
  purgeGoogleHome,
  type GoogleHomePurge,
} from "./purge.js";
