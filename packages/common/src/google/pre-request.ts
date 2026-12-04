/** Historical pre-request failure pairs retained for existing digest-ledger rows.
 * A new transport must prove a failure happened before dispatch before adding a pair. */
export const PRE_REQUEST_FAILURES: readonly string[] = Object.freeze(["transport_incompatible/spawn_failed", "unavailable/config"]);
