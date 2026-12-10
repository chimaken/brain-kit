# Supported HTTP coverage

This matrix connects the [HTTP specification](http-api.md) to runtime evidence.
The inventory test observes the Hono instance assembled by `createApp`, including
all supported and internal method/path pairs. Disposable brain roots, SQLite,
fake backends and injected transports keep the checks keyless.

Each ordinary row runs the named `mounted supported handler: METHOD PATH` test
in [http-supported-mounts.test.ts](../packages/ui-server/tests/http-supported-mounts.test.ts)
(`checkHandler`, `packages/ui-server/tests/http-supported-mounts.test.ts`).
The explicit [lifetime audit](../packages/ui-server/tests/helpers/http-mount-lifetimes.ts)
permits a bounded group of immutable readers to share startup, with a new owner
per case. Principal enumeration, activity ownership, CLI dispatch, caches,
mutations and lifecycle distinctions keep fresh applications. Repeated and
permuted readers retain the same response oracles; a failed case destroys its
whole environment before the next reader.

That request carries a real owner cookie and checks the handler's response or
side effect. Public login verification also has a successful mounted login
check in A; successful passkey cryptographic verification uses the injected
verifier in P. The mounted passkey checks establish routing, challenge creation,
management and handler-specific rejection independently of that verifier.

W uses a real local Bun listener and observes `server_hello` after upgrading.
The four named positive tests are `real WebSocket admission: untrusted proxy
accepts a matching HTTPS Origin`, `real WebSocket admission: trusted proxy
accepts forwarded HTTPS`, `real WebSocket admission: trusted proxy maps WSS to
HTTPS` and `real WebSocket admission: trusted proxy maps WS to HTTP`
(`real WebSocket admission:`, `packages/ui-server/tests/http-websocket-admission.test.ts`).
An HTTP response other than 403 is insufficient evidence of admission.

The final column names detailed behavior checks below. Some existing checks
exercise a route factory or its underlying store/CLI; they complement each
row's real mounting check. They do not establish mounting by themselves.

| Supported operation | Mounted receipt | Detailed checks |
| --- | --- | --- |
| `GET /api/storage/removals` | `mounted supported handler: GET /api/storage/removals` | SM |
| `POST /api/storage/removals/inspection` | `mounted supported handler: POST /api/storage/removals/inspection` | SM |
| `POST /api/storage/removals/reviews` | `mounted supported handler: POST /api/storage/removals/reviews` | SM |
| `POST /api/storage/removals/undo-reviews` | `mounted supported handler: POST /api/storage/removals/undo-reviews` | SM |
| `POST /api/storage/removals` | `mounted supported handler: POST /api/storage/removals` | SM |
| `GET /api/storage/removals/:id` | `mounted supported handler: GET /api/storage/removals/:id` | SM |
| `DELETE /api/storage/removals/:id` | `mounted supported handler: DELETE /api/storage/removals/:id` | SM |
| `GET /api/storage/maintenance` | `mounted supported handler: GET /api/storage/maintenance` | SM |
| `POST /api/storage/maintenance` | `mounted supported handler: POST /api/storage/maintenance` | SM |
| `GET /api/storage/maintenance/:id` | `mounted supported handler: GET /api/storage/maintenance/:id` | SM |
| `DELETE /api/storage/maintenance/:id` | `mounted supported handler: DELETE /api/storage/maintenance/:id` | SM |
| `GET /api/storage/history` | `mounted supported handler: GET /api/storage/history` | SG |
| `GET /api/storage/guidance` | `mounted supported handler: GET /api/storage/guidance` | SG |
| `GET /api/storage/events` | `mounted supported handler: GET /api/storage/events` | SE |
| `GET /api/storage` | `mounted supported handler: GET /api/storage` | ST |
| `POST /api/storage/scans` | `mounted supported handler: POST /api/storage/scans` | ST |
| `DELETE /api/storage/scans/:id` | `mounted supported handler: DELETE /api/storage/scans/:id` | ST |
| `GET /api/storage/scans/:id/entries` | `mounted supported handler: GET /api/storage/scans/:id/entries` | ST |
| `GET /api/storage/scans/:id/tree` | `mounted supported handler: GET /api/storage/scans/:id/tree` | ST |
| `GET /api/storage/scans/:id/entries/:entryId/references` | `mounted supported handler: GET /api/storage/scans/:id/entries/:entryId/references` | ST |
| `GET /api/activity/rollups` | `mounted supported handler: GET /api/activity/rollups` | R |
| `GET /api/activity/runs` | `mounted supported handler: GET /api/activity/runs` | R |
| `GET /api/activity/runs/:runId` | `mounted supported handler: GET /api/activity/runs/:runId` | R |
| `GET /api/activity/stats` | `mounted supported handler: GET /api/activity/stats` | R |
| `GET /api/activity/turn-timings/summary` | `mounted supported handler: GET /api/activity/turn-timings/summary` | R |
| `GET /api/attachments/:fileId` | `mounted supported handler: GET /api/attachments/:fileId` | X |
| `POST /api/auth/login` | `mounted supported handler: POST /api/auth/login` | A, P, Z |
| `POST /api/auth/logout` | `mounted supported handler: POST /api/auth/logout` | A, P |
| `GET /api/auth/methods` | `mounted supported handler: GET /api/auth/methods` | P |
| `DELETE /api/auth/passkey/:id` | `mounted supported handler: DELETE /api/auth/passkey/:id` | P, O |
| `PUT /api/auth/passkey/:id` | `mounted supported handler: PUT /api/auth/passkey/:id` | P, O, Z |
| `GET /api/auth/passkey/list` | `mounted supported handler: GET /api/auth/passkey/list` | P, O |
| `POST /api/auth/passkey/login-options` | `mounted supported handler: POST /api/auth/passkey/login-options` | P |
| `POST /api/auth/passkey/login-verify` | `mounted supported handler: POST /api/auth/passkey/login-verify` | P |
| `POST /api/auth/passkey/register-options` | `mounted supported handler: POST /api/auth/passkey/register-options` | P, O |
| `POST /api/auth/passkey/register-verify` | `mounted supported handler: POST /api/auth/passkey/register-verify` | P, O, Z |
| `GET /api/auth/principals` | `mounted supported handler: GET /api/auth/principals` | D, O |
| `POST /api/auth/principals` | `mounted supported handler: POST /api/auth/principals` | D, O |
| `DELETE /api/auth/principals/:id` | `mounted supported handler: DELETE /api/auth/principals/:id` | D, O |
| `GET /api/auth/principals/:id/reference-grants` | `mounted supported handler: GET /api/auth/principals/:id/reference-grants` | RG, O |
| `POST /api/auth/principals/:id/reference-grants` | `mounted supported handler: POST /api/auth/principals/:id/reference-grants` | RG, O, Z |
| `DELETE /api/auth/principals/:id/reference-grants/:grantId` | `mounted supported handler: DELETE /api/auth/principals/:id/reference-grants/:grantId` | RG, O |
| `POST /api/brain/add` | `mounted supported handler: POST /api/brain/add` | B, C, Z |
| `GET /api/brain/briefing` | `mounted supported handler: GET /api/brain/briefing` | B |
| `POST /api/brain/index` | `mounted supported handler: POST /api/brain/index` | B, C |
| `GET /api/brain/list` | `mounted supported handler: GET /api/brain/list` | B |
| `GET /api/brain/search` | `mounted supported handler: GET /api/brain/search` | B, V |
| `GET /api/brain/stats` | `mounted supported handler: GET /api/brain/stats` | B |
| `GET /api/brain/stats/history` | `mounted supported handler: GET /api/brain/stats/history` | B |
| `POST /api/brain/sync` | `mounted supported handler: POST /api/brain/sync` | B, Y |
| `GET /api/drafts` | `mounted supported handler: GET /api/drafts` | X |
| `GET /api/drafts/:id/code-changes` | `mounted supported handler: GET /api/drafts/:id/code-changes` | S |
| `PUT /api/drafts/:id/code-changes` | `mounted supported handler: PUT /api/drafts/:id/code-changes` | S |
| `GET /api/drafts/:id/profile` | `mounted supported handler: GET /api/drafts/:id/profile` | X |
| `PUT /api/drafts/:id/profile` | `mounted supported handler: PUT /api/drafts/:id/profile` | X |
| `GET /api/drafts/:draftId` | `mounted supported handler: GET /api/drafts/:draftId` | X |
| `PUT /api/drafts/:draftId` | `mounted supported handler: PUT /api/drafts/:draftId` | X |
| `DELETE /api/drafts/:draftId` | `mounted supported handler: DELETE /api/drafts/:draftId` | X |
| `POST /api/drafts/:draftId/attachments` | `mounted supported handler: POST /api/drafts/:draftId/attachments` | X |
| `POST /api/drafts/:draftId/bind` | `mounted supported handler: POST /api/drafts/:draftId/bind` | X |
| `POST /api/drafts/:draftId/files` | `mounted supported handler: POST /api/drafts/:draftId/files` | X |
| `POST /api/markup/:requestId` | `mounted supported handler: POST /api/markup/:requestId` | X |
| `GET /api/markup/:requestId/source` | `mounted supported handler: GET /api/markup/:requestId/source` | X |
| `GET /api/files/content` | `mounted supported handler: GET /api/files/content` | F, V |
| `GET /api/geo/coastline` | `mounted supported handler: GET /api/geo/coastline` | G, V |
| `GET /api/governance/events` | `mounted supported handler: GET /api/governance/events` | GV |
| `GET /api/health` | `mounted supported handler: GET /api/health` | H |
| `GET /api/hygiene/review` | `mounted supported handler: GET /api/hygiene/review` | HY |
| `POST /api/hygiene/review` | `mounted supported handler: POST /api/hygiene/review` | HY |
| `GET /api/hygiene/review/details/:itemId` | `mounted supported handler: GET /api/hygiene/review/details/:itemId` | HY |
| `POST /api/hygiene/review/preview` | `mounted supported handler: POST /api/hygiene/review/preview` | HY |
| `POST /api/internal/inbox/poke` | `mounted supported handler: POST /api/internal/inbox/poke` | I |
| `GET /api/models` | `mounted supported handler: GET /api/models` | M |
| `PUT /api/models/hidden` | `mounted supported handler: PUT /api/models/hidden` | M, V |
| `POST /api/models/refresh` | `mounted supported handler: POST /api/models/refresh` | M |
| `GET /api/providers` | `mounted supported handler: GET /api/providers` | M |
| `GET /api/push/public-key` | `mounted supported handler: GET /api/push/public-key` | U |
| `POST /api/push/subscribe` | `mounted supported handler: POST /api/push/subscribe` | U |
| `GET /api/push/subscriptions` | `mounted supported handler: GET /api/push/subscriptions` | U |
| `POST /api/push/unsubscribe` | `mounted supported handler: POST /api/push/unsubscribe` | U |
| `POST /api/render` | `mounted supported handler: POST /api/render` | E |
| `GET /api/sessions` | `mounted supported handler: GET /api/sessions` | S |
| `GET /api/sessions/:id/code-changes` | `mounted supported handler: GET /api/sessions/:id/code-changes` | S |
| `PUT /api/sessions/:id/code-changes` | `mounted supported handler: PUT /api/sessions/:id/code-changes` | S |
| `GET /api/sessions/:id/profile` | `mounted supported handler: GET /api/sessions/:id/profile` | S |
| `PUT /api/sessions/:id/profile` | `mounted supported handler: PUT /api/sessions/:id/profile` | S |
| `GET /api/sessions/:id` | `mounted supported handler: GET /api/sessions/:id` | S |
| `GET /api/sessions/:sessionId/turns/:turnId/revert/plan` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/revert/plan` | RV |
| `GET /api/sessions/:sessionId/turns/:turnId/revert` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/revert` | RV |
| `GET /api/sessions/:sessionId/turns/:turnId/revert/:operationId` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/revert/:operationId` | RV |
| `POST /api/chat-deletions` | `mounted supported handler: POST /api/chat-deletions` | CD |
| `GET /api/chat-deletions/:operationId` | `mounted supported handler: GET /api/chat-deletions/:operationId` | CD |
| `GET /api/google/disconnect` | `mounted supported handler: GET /api/google/disconnect` | GD |
| `POST /api/google/disconnect` | `mounted supported handler: POST /api/google/disconnect` | GD |
| `POST /api/sessions/:sessionId/turns/:turnId/revert` | `mounted supported handler: POST /api/sessions/:sessionId/turns/:turnId/revert` | RV |
| `GET /api/sessions/:sessionId/turns/:turnId/journal` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/journal` | J |
| `GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/preview` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/preview` | J |
| `GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/:side` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/:side` | J |
| `GET /api/sessions/:sessionId/turns/:turnId/journal/code/preview` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/journal/code/preview` | J |
| `POST /api/sessions/:sessionId/turns/:turnId/journal/code/revert` | `mounted supported handler: POST /api/sessions/:sessionId/turns/:turnId/journal/code/revert` | J |
| `GET /api/sessions/:sessionId/turns/:turnId/journal/code/revert/:id` | `mounted supported handler: GET /api/sessions/:sessionId/turns/:turnId/journal/code/revert/:id` | J |
| `GET /api/journal/configuration-coverage` | `mounted supported handler: GET /api/journal/configuration-coverage` | J |
| `GET /api/sessions/:id/safety` | `mounted supported handler: GET /api/sessions/:id/safety` | S |
| `POST /api/sessions/:id/safety/reviews/prepare` | `mounted supported handler: POST /api/sessions/:id/safety/reviews/prepare` | SR |
| `POST /api/sessions/:id/safety/reviews/:requestId/commit` | `mounted supported handler: POST /api/sessions/:id/safety/reviews/:requestId/commit` | SR |
| `POST /api/sessions/:id/safety/reviews/future/prepare` | `mounted supported handler: POST /api/sessions/:id/safety/reviews/future/prepare` | SR |
| `POST /api/sessions/:id/safety/reviews/future/commit` | `mounted supported handler: POST /api/sessions/:id/safety/reviews/future/commit` | SR |
| `POST /api/sessions/:id/safety/reviews/future/status` | `mounted supported handler: POST /api/sessions/:id/safety/reviews/future/status` | SR |
| `GET /api/sessions/:id/network-grants` | `mounted supported handler: GET /api/sessions/:id/network-grants` | NG |
| `DELETE /api/sessions/:id/network-grants/:grantId` | `mounted supported handler: DELETE /api/sessions/:id/network-grants/:grantId` | NG |
| `GET /api/sessions/:id/attachment-reads` | `mounted supported handler: GET /api/sessions/:id/attachment-reads` | X |
| `GET /api/sessions/:id/recovery` | `mounted supported handler: GET /api/sessions/:id/recovery` | S |
| `POST /api/queue` | `mounted supported handler: POST /api/queue` | Q |
| `GET /api/schedules` | `mounted supported handler: GET /api/schedules` | K |
| `POST /api/schedules` | `mounted supported handler: POST /api/schedules` | K |
| `POST /api/schedules/:id/cancel` | `mounted supported handler: POST /api/schedules/:id/cancel` | K |
| `POST /api/schedules/:id/reconcile` | `mounted supported handler: POST /api/schedules/:id/reconcile` | K |
| `GET /api/schedules/due` | `mounted supported handler: GET /api/schedules/due` | K |
| `POST /api/schedules/proposals` | `mounted supported handler: POST /api/schedules/proposals` | K |
| `POST /api/schedules/proposals/:id/approve` | `mounted supported handler: POST /api/schedules/proposals/:id/approve` | K |
| `POST /api/share` | `mounted supported handler: POST /api/share` | J, Q |
| `GET /api/status` | `mounted supported handler: GET /api/status` | T |
| `POST /api/status/safety-recording/recover` | `mounted supported handler: POST /api/status/safety-recording/recover` | T |
| `POST /api/status/worker-host` | `mounted supported handler: POST /api/status/worker-host` | T |
| `GET /api/voice/keyterms` | `mounted supported handler: GET /api/voice/keyterms` | N |
| `GET /api/voice/overrides` | `mounted supported handler: GET /api/voice/overrides` | N |
| `GET /api/voice/providers` | `mounted supported handler: GET /api/voice/providers` | R |
| `GET /api/voice/personas` | `mounted supported handler: GET /api/voice/personas` | VP |
| `POST /api/voice/personas` | `mounted supported handler: POST /api/voice/personas` | VP |
| `GET /api/voice/personas/:id` | `mounted supported handler: GET /api/voice/personas/:id` | VP |
| `PUT /api/voice/personas/:id` | `mounted supported handler: PUT /api/voice/personas/:id` | VP |
| `DELETE /api/voice/personas/:id` | `mounted supported handler: DELETE /api/voice/personas/:id` | VP |
| `GET /api/settings/voice` | `mounted supported handler: GET /api/settings/voice` | VP, LV |
| `PUT /api/settings/voice` | `mounted supported handler: PUT /api/settings/voice` | VP, LV |
| `GET /api/voice/dictation/settings` | `mounted supported handler: GET /api/voice/dictation/settings` | R |
| `PUT /api/voice/dictation/settings` | `mounted supported handler: PUT /api/voice/dictation/settings` | R |
| `GET /api/voice/capabilities` | `mounted supported handler: GET /api/voice/capabilities` | R |
| `GET /api/voice/recordings/:recordingId/transcription` | `mounted supported handler: GET /api/voice/recordings/:recordingId/transcription` | R |
| `PUT /api/voice/recordings/:recordingId/transcription` | `mounted supported handler: PUT /api/voice/recordings/:recordingId/transcription` | R |
| `DELETE /api/voice/recordings/:recordingId/transcription` | `mounted supported handler: DELETE /api/voice/recordings/:recordingId/transcription` | R |
| `POST /api/voice/session` | `mounted supported handler: POST /api/voice/session` | N |
| `POST /api/voice/token` | `mounted supported handler: POST /api/voice/token` | N |
| `POST /share-target` | `mounted supported handler: POST /share-target` | L |
| `GET /ws` | Real upgrade and server_hello | W |

## Named behavior checks

**SR — Individual safety review.**

The mounted checks use a signed password-owner cookie and matching Origin to
reach both review handlers on the real application. An unavailable history
returns its specific refusal with no prepared request or decision. The
[owner safety review suite](../packages/ui-server/tests/owner-safety-review.test.ts)
additionally exercises successful individual A/B/C verdicts, immutable replay,
live HTTP/WS authority, FULL-writer races, expiry, retirement, capacity and
cross-root handle binding through authenticated loopback transports. Each
mutation operation retains a fresh application/database under the lifetime
audit; review fixtures never share request reservations or verdict state.

J uses the real host admission, tool-completion and terminal observations,
checks authenticated session/turn isolation and reads exact retained CRLF bytes
(`host admission, tool completion and terminal observation`,
`packages/ui-server/tests/ws-turn-journal.test.ts`). The real Chrome
matrix covers live/replay at 320/1280 in both themes, receipt focus stability,
reader heading focus, raw download, 200% zoom and Escape return; storage tests
cover start refusal, mid-turn partial work, overlapping observations and leases.

**HY — Human-started hygiene review.**

- `createApp mounts authenticated review operations and invokes no backend through start, pause or resume` ([source](../packages/ui-server/tests/hygiene-review.test.ts)). (`createApp mounts authenticated review operations and invokes no backend through start, pause or resume`, `packages/ui-server/tests/hygiene-review.test.ts`). This runs the real core CLI through the mounted application and proves repeated resume identity without backend inference.
- `HTTP review and preview reject extra authority/input fields and expose the same persisted read` ([source](../packages/ui-server/tests/hygiene-review.test.ts)) (`HTTP review and preview reject extra authority/input fields and expose the same persisted read`, `packages/ui-server/tests/hygiene-review.test.ts`) and the typed-field/picker tests cover strict inputs, current preview versions and fingerprint-bound repairs.
- `the owner reads the recorded facts; every delegated and ambient principal is refused by direct request` ([source](../packages/ui-server/tests/reference-worktree-hygiene.test.ts)) (`the owner reads the recorded facts; every delegated and ambient principal is refused by direct request`, `packages/ui-server/tests/reference-worktree-hygiene.test.ts`). The sibling owner-only detail tests prove the per-request access fact, read-only facts, changed and gone replies with no values, and no private byte in any replicated surface.


**H — Liveness.**

- `/api/health is public and carries no version/SHA` ([source](../packages/ui-server/tests/app-wiring.test.ts)), (`/api/health is public and carries no version/SHA`, `packages/ui-server/tests/app-wiring.test.ts`)
- `shutdown refuses health before touching the closed database` ([source](../packages/ui-server/tests/app-wiring.test.ts)), (`shutdown refuses health before touching the closed database`, `packages/ui-server/tests/app-wiring.test.ts`).
- `the public health route reports only unhealthy for a dead SQLite handle` ([source](../packages/ui-server/tests/app-wiring.test.ts)), (`the public health route reports only unhealthy for a dead SQLite handle`, `packages/ui-server/tests/app-wiring.test.ts`).

**T — Operational status.**

- `mounted status reports the installed release and preserves the application commit` ([source](../packages/ui-server/tests/software-status.test.ts)), (`mounted status reports the installed release and preserves the application commit`, `packages/ui-server/tests/software-status.test.ts`)
- `the status envelope carries the typed SystemStatus software object` ([source](../packages/ui-server/tests/software-status.test.ts)), (`the status envelope carries the typed SystemStatus software object`, `packages/ui-server/tests/software-status.test.ts`)
- `has every field, and never the token` ([source](../packages/ui-server/tests/subscription-status.test.ts)), (`has every field, and never the token`, `packages/ui-server/tests/subscription-status.test.ts`)
- `a turn's runtime report and auth failure are kept for /api/status, on that turn's run` ([source](../packages/ui-server/tests/ws-runtime-status.test.ts)), (`a turn's runtime report and auth failure are kept for /api/status, on that turn's run`, `packages/ui-server/tests/ws-runtime-status.test.ts`)
- `a failing host boots anyway, logs the named requirement once, and /api/status reports it` ([source](../packages/ui-server/tests/worker-host-status.test.ts)), (`a failing host boots anyway, logs the named requirement once, and /api/status reports it`, `packages/ui-server/tests/worker-host-status.test.ts`)
- `re-runs the real probe and records what it found, in both directions` ([source](../packages/ui-server/tests/worker-host-status.test.ts)), (`re-runs the real probe and records what it found, in both directions`, `packages/ui-server/tests/worker-host-status.test.ts`)
- `is behind the auth guard` ([source](../packages/ui-server/tests/worker-host-status.test.ts)), (`is behind the auth guard`, `packages/ui-server/tests/worker-host-status.test.ts`)
- `the status route shows the recorder to the owner only, and recovery requires the owner` ([source](../packages/ui-server/tests/safety-containment.test.ts)), (`the status route shows the recorder to the owner only, and recovery requires the owner`, `packages/ui-server/tests/safety-containment.test.ts`)
- `boots, warns once in the log, and keeps the warning on /api/status and through Check again` ([source](../packages/ui-server/tests/worker-host-status.test.ts)), (`boots, warns once in the log, and keeps the warning on /api/status and through Check again`, `packages/ui-server/tests/worker-host-status.test.ts`)

**A — Password access and revocation.**

- `real app password login issues a usable owner cookie and logout revokes it` ([source](../packages/ui-server/tests/http-principal-boundaries.test.ts)), (`real app password login issues a usable owner cookie and logout revokes it`, `packages/ui-server/tests/http-principal-boundaries.test.ts`)
- `wrong password is rejected` ([source](../packages/ui-server/tests/auth.test.ts)), (`wrong password is rejected`, `packages/ui-server/tests/auth.test.ts`)
- `login is rate limited per client IP` ([source](../packages/ui-server/tests/auth.test.ts)), (`login is rate limited per client IP`, `packages/ui-server/tests/auth.test.ts`)
- `the live-principal cap returns 503 without creating a session` ([source](../packages/ui-server/tests/auth.test.ts)), (`the live-principal cap returns 503 without creating a session`, `packages/ui-server/tests/auth.test.ts`)

**P — Passkey ceremonies and metadata.**

- `reports passkey availability per RP` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`reports passkey availability per RP`, `packages/ui-server/tests/passkeys.test.ts`)
- `valid assertion sets the session cookie and updates the credential` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`valid assertion sets the session cookie and updates the credential`, `packages/ui-server/tests/passkeys.test.ts`)
- `register-verify stores the credential` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`register-verify stores the credential`, `packages/ui-server/tests/passkeys.test.ts`)
- `list, rename, delete round-trip` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`list, rename, delete round-trip`, `packages/ui-server/tests/passkeys.test.ts`)
- `challenges are single-use, typed, and expire` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`challenges are single-use, typed, and expire`, `packages/ui-server/tests/passkeys.test.ts`)
- `password login is refused once a passkey exists for the RP` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`password login is refused once a passkey exists for the RP`, `packages/ui-server/tests/passkeys.test.ts`)

**O — Owner boundary with populated stores.**

- `real owner management rejects a live agent against populated principal and credential stores` ([source](../packages/ui-server/tests/http-principal-boundaries.test.ts)), (`real owner management rejects a live agent against populated principal and credential stores`, `packages/ui-server/tests/http-principal-boundaries.test.ts`)
- `non-password mode rejects every passkey route` ([source](../packages/ui-server/tests/passkeys.test.ts)), (`non-password mode rejects every passkey route`, `packages/ui-server/tests/passkeys.test.ts`)

**D — Delegated principal lifecycle.**

- `mint returns a one-time Hono cookie without replacing the owner's session` ([source](../packages/ui-server/tests/principal-routes.test.ts)), (`mint returns a one-time Hono cookie without replacing the owner's session`, `packages/ui-server/tests/principal-routes.test.ts`)
- `ttlDays validates its bounds and persists the default and maximum` ([source](../packages/ui-server/tests/principal-routes.test.ts)), (`ttlDays validates its bounds and persists the default and maximum`, `packages/ui-server/tests/principal-routes.test.ts`)
- `revocation rejects the cookie on the next request and leaves the owner live` ([source](../packages/ui-server/tests/principal-routes.test.ts)), (`revocation rejects the cookie on the next request and leaves the owner live`, `packages/ui-server/tests/principal-routes.test.ts`)
- `self-revocation is a logout and missing or already-revoked ids are 404` ([source](../packages/ui-server/tests/principal-routes.test.ts)), (`self-revocation is a logout and missing or already-revoked ids are 404`, `packages/ui-server/tests/principal-routes.test.ts`)
- `ambient modes return the same not-enabled response on all three routes` ([source](../packages/ui-server/tests/principal-routes.test.ts)), (`ambient modes return the same not-enabled response on all three routes`, `packages/ui-server/tests/principal-routes.test.ts`)

**RG — Reference-source grants.**

- `an owner creates, lists and revokes a principal's grants` ([source](../packages/ui-server/tests/reference-grants.test.ts))
- `validation, unknown principals, duplicates and non-owners refuse` ([source](../packages/ui-server/tests/reference-grants.test.ts))
- `principal revocation reports lost reference authority` ([source](../packages/ui-server/tests/reference-grants.test.ts))
- `revoking the grant or its principal removes authority immediately` ([source](../packages/ui-server/tests/reference-grants.test.ts))

**B — Corpus transport and CLI errors.**

- `places flags before -- and a --prefixed search query after it` ([source](../packages/ui-server/tests/brain-client.test.ts)), (`places flags before -- and a --prefixed search query after it`, `packages/ui-server/tests/brain-client.test.ts`)
- `HTTP search deadlines return 504 and reap the stalled process` ([source](../packages/ui-server/tests/brain-client.test.ts)), (`HTTP search deadlines return 504 and reap the stalled process`, `packages/ui-server/tests/brain-client.test.ts`)
- `a stats embeddings count the CLI could not take reaches the HTTP body as null, not 0` ([source](../packages/ui-server/tests/brain-client.test.ts)), (`a stats embeddings count the CLI could not take reaches the HTTP body as null, not 0`, `packages/ui-server/tests/brain-client.test.ts`)
- “stats history runs `brain stats --history` and the route passes its nulls through” ([source](../packages/ui-server/tests/brain-client.test.ts)), (`stats history runs`, `packages/ui-server/tests/brain-client.test.ts`)
- `mounted corpus handlers preserve CLI failures and sync terminates with an unsuccessful SSE frame` ([source](../packages/ui-server/tests/http-cli-errors.test.ts)), (`mounted corpus handlers preserve CLI failures and sync terminates with an unsuccessful SSE frame`, `packages/ui-server/tests/http-cli-errors.test.ts`)

**C — Capture and index recovery.**

- `capture keeps partial success and retry runs only index through the actual CLI adapter` ([source](../packages/ui-server/tests/capture-outcome.test.ts)), (`capture keeps partial success and retry runs only index through the actual CLI adapter`, `packages/ui-server/tests/capture-outcome.test.ts`)
- `mounted capture rejects incorrect JSON media, oversized bytes and missing content without invoking add` ([source](../packages/ui-server/tests/http-validation.test.ts)), (`mounted capture rejects incorrect JSON media, oversized bytes and missing content without invoking add`, `packages/ui-server/tests/http-validation.test.ts`)

**Y — Sync reservation.**

- `reserves canonical roots across routes and disconnects, and releases after exit` ([source](../packages/ui-server/tests/sync-reservation.test.ts)), (`reserves canonical roots across routes and disconnects, and releases after exit`, `packages/ui-server/tests/sync-reservation.test.ts`)
- `startup failure releases the reservation for a retry` ([source](../packages/ui-server/tests/sync-reservation.test.ts)), (`startup failure releases the reservation for a retry`, `packages/ui-server/tests/sync-reservation.test.ts`)

**V — Mounted validation.**

- `mounted input validation returns route-specific errors for corpus, files, geometry and hidden models` ([source](../packages/ui-server/tests/http-validation.test.ts)), (`mounted input validation returns route-specific errors for corpus, files, geometry and hidden models`, `packages/ui-server/tests/http-validation.test.ts`)

**F — Content and byte ranges.**

- `an uncompressed, all-ASCII PDF is served as binary, not as its source` ([source](../packages/ui-server/tests/files-walker.test.ts)), (`an uncompressed, all-ASCII PDF is served as binary, not as its source`, `packages/ui-server/tests/files-walker.test.ts`)
- `rejects file_too_large` ([source](../packages/ui-server/tests/files-walker.test.ts)), (`rejects file_too_large`, `packages/ui-server/tests/files-walker.test.ts`)
- `rejects symlink escape` ([source](../packages/ui-server/tests/files-walker.test.ts)), (`rejects symlink escape`, `packages/ui-server/tests/files-walker.test.ts`)
- `a child of an existing file is not found without leaking its absolute path` ([source](../packages/ui-server/tests/files-walker.test.ts)), (`a child of an existing file is not found without leaking its absolute path`, `packages/ui-server/tests/files-walker.test.ts`)
- `Safari's two-byte probe gets a 206 with its length, and the frame headers` ([source](../packages/ui-server/tests/files-raw-range.test.ts)), (`Safari's two-byte probe gets a 206 with its length, and the frame headers`, `packages/ui-server/tests/files-raw-range.test.ts`)
- `a range that starts past the end is a 416 naming the size` ([source](../packages/ui-server/tests/files-raw-range.test.ts)), (`a range that starts past the end is a 416 naming the size`, `packages/ui-server/tests/files-raw-range.test.ts`)
- `a HEAD request ignores Range, which applies to GET only` ([source](../packages/ui-server/tests/files-raw-range.test.ts)), (`a HEAD request ignores Range, which applies to GET only`, `packages/ui-server/tests/files-raw-range.test.ts`)

**R — Activity reads and accounting.**

- `owner timing summary separates builds, open and absent steps, and caps the record window` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`owner timing summary separates builds, open and absent steps, and caps the record window`, `packages/ui-server/tests/routes-activity.test.ts`)

- `runs list splits live and history, newest first, with filters` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`runs list splits live and history, newest first, with filters`, `packages/ui-server/tests/routes-activity.test.ts`)
- `run detail omits tool payload events unless ?include=payloads asks` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`run detail omits tool payload events unless ?include=payloads asks`, `packages/ui-server/tests/routes-activity.test.ts`)
- `a pruned run resolves to its rollup; an unknown id 404s (R26)` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`a pruned run resolves to its rollup; an unknown id 404s (R26)`, `packages/ui-server/tests/routes-activity.test.ts`)
- `rollups aggregate per day/job/session from root accounting, in the configured zone` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`rollups aggregate per day/job/session from root accounting, in the configured zone`, `packages/ui-server/tests/routes-activity.test.ts`)
- `rollups route sums only priced runs and counts the NULLs at every group (AE3)` ([source](../packages/ui-server/tests/routes-activity.test.ts)), (`rollups route sums only priced runs and counts the NULLs at every group (AE3)`, `packages/ui-server/tests/routes-activity.test.ts`)
- `GET /activity/stats serves the figures; days defaults to 30 and is clamped to 1..90` ([source](../packages/ui-server/tests/activity-stats.test.ts)), (`GET /activity/stats serves the figures; days defaults to 30 and is clamped to 1..90`, `packages/ui-server/tests/activity-stats.test.ts`)

The six named `GROUP AXIS rounds the completed multi-run sum to four decimals`
cases cover days/jobs/sessions and costUsd/effectiveCostUsd separately
(`rounds the completed multi-run sum`, `packages/ui-server/tests/activity-rollup-rounding.test.ts`).
`storage, run detail and stats retain the same fixture's original precision`
checks that rounding remains at the response boundary
(`storage, run detail and stats retain the same fixture's original precision`,
`packages/ui-server/tests/activity-rollup-rounding.test.ts`).
`rounding preserves all counters and known-zero versus unknown effective costs`
checks both nonempty priced and mixed-knownness fixtures
(`rounding preserves all counters and known-zero versus unknown effective costs`,
`packages/ui-server/tests/activity-rollup-rounding.test.ts`).

**I — Local poke.**

- `separate server processes rotate boot authorization and recover the persisted lease` ([source](../packages/ui-server/tests/inbox-runtime.test.ts)), (`separate server processes rotate boot authorization and recover the persisted lease`, `packages/ui-server/tests/inbox-runtime.test.ts`)
- `unconfigured poke is unavailable and invalid runtime provisioning refuses boot` ([source](../packages/ui-server/tests/inbox-runtime.test.ts)), (`unconfigured poke is unavailable and invalid runtime provisioning refuses boot`, `packages/ui-server/tests/inbox-runtime.test.ts`)

**M — Model roster and discovery.**

- `PUT /models/hidden persists the set and drops it from the picker` ([source](../packages/ui-server/tests/models-routes.test.ts)), (`PUT /models/hidden persists the set and drops it from the picker`, `packages/ui-server/tests/models-routes.test.ts`)
- `a hidden profile still resolves for sessions pinned to it` ([source](../packages/ui-server/tests/models-routes.test.ts)), (`a hidden profile still resolves for sessions pinned to it`, `packages/ui-server/tests/models-routes.test.ts`)
- `PUT /models/hidden rejects a malformed body` ([source](../packages/ui-server/tests/models-routes.test.ts)), (`PUT /models/hidden rejects a malformed body`, `packages/ui-server/tests/models-routes.test.ts`)
- `POST /models/refresh answers 409 when the backend has no discovery` ([source](../packages/ui-server/tests/models-routes.test.ts)), (`POST /models/refresh answers 409 when the backend has no discovery`, `packages/ui-server/tests/models-routes.test.ts`)
- `mounted model refresh updates the roster and keeps the last nonempty roster on discovery failure` ([source](../packages/ui-server/tests/http-discovery-voice.test.ts)), (`mounted model refresh updates the roster and keeps the last nonempty roster on discovery failure`, `packages/ui-server/tests/http-discovery-voice.test.ts`)

**S — Session ownership and partial availability.**

- `GET /sessions unions, tags, and globally sorts backend sessions` ([source](../packages/ui-server/tests/session-routes-multi-backend.test.ts)), (`GET /sessions unions, tags, and globally sorts backend sessions`, `packages/ui-server/tests/session-routes-multi-backend.test.ts`)
- `keeps healthy histories when another backend throws, and recovers on retry` ([source](../packages/ui-server/tests/session-routes-multi-backend.test.ts)), (`keeps healthy histories when another backend throws, and recovers on retry`, `packages/ui-server/tests/session-routes-multi-backend.test.ts`)
- `bounds stalled backends and coalesces scans across concurrent requests` ([source](../packages/ui-server/tests/session-routes-multi-backend.test.ts)), (`bounds stalled backends and coalesces scans across concurrent requests`, `packages/ui-server/tests/session-routes-multi-backend.test.ts`)
- `GET /sessions/:id reads history from the persisted owner backend` ([source](../packages/ui-server/tests/session-routes-multi-backend.test.ts)), (`GET /sessions/:id reads history from the persisted owner backend`, `packages/ui-server/tests/session-routes-multi-backend.test.ts`)
- `a known session answers 200 with an envelope; an unknown one 404 SESSION_NOT_FOUND` ([source](../packages/ui-server/tests/session-recovery-http.test.ts)), (`a known session answers 200 with an envelope; an unknown one 404 SESSION_NOT_FOUND`, `packages/ui-server/tests/session-recovery-http.test.ts`)
- `a revoked login gets the auth envelope and no identities` ([source](../packages/ui-server/tests/session-recovery-http.test.ts)), (`a revoked login gets the auth envelope and no identities`, `packages/ui-server/tests/session-recovery-http.test.ts`)
- `a storage failure is a 500, never a successful unknown` ([source](../packages/ui-server/tests/session-recovery-http.test.ts)), (`a storage failure is a 500, never a successful unknown`, `packages/ui-server/tests/session-recovery-http.test.ts`)
- `a host without the route reads as too old` ([source](../packages/ui-server/tests/session-recovery-http.test.ts)), (`a host without the route reads as too old`, `packages/ui-server/tests/session-recovery-http.test.ts`)

**U — Push ownership and SDK renewal.**

- `SDK push renewal reaches the mounted subscribe handler and retains principal isolation` ([source](../packages/ui-server/tests/http-principal-boundaries.test.ts)), (`SDK push renewal reaches the mounted subscribe handler and retains principal isolation`, `packages/ui-server/tests/http-principal-boundaries.test.ts`)
- `the public key is served; the private key has no route anywhere` ([source](../packages/ui-server/tests/push.test.ts)), (`the public key is served; the private key has no route anywhere`, `packages/ui-server/tests/push.test.ts`)
- `a malformed subscription is a 400, not a crash` ([source](../packages/ui-server/tests/push.test.ts)), (`a malformed subscription is a 400, not a crash`, `packages/ui-server/tests/push.test.ts`)

**Q — Authenticated intake.**

- `real CLI queues trusted work, survives a lost response and rejects wrong, revoked or mismatched credentials` ([source](../packages/ui-server/tests/inbox-intake.test.ts)), (`real CLI queues trusted work, survives a lost response and rejects wrong, revoked or mismatched credentials`, `packages/ui-server/tests/inbox-intake.test.ts`)
- `authority overrides are rejected by both mounted endpoints` ([source](../packages/ui-server/tests/inbox-intake.test.ts)), (`authority overrides are rejected by both mounted endpoints`, `packages/ui-server/tests/inbox-intake.test.ts`)
- `revocation while the mounted route awaits its body prevents intake` ([source](../packages/ui-server/tests/inbox-intake.test.ts)), (`revocation while the mounted route awaits its body prevents intake`, `packages/ui-server/tests/inbox-intake.test.ts`)

**K — Scheduled tasks.**

- `the operator reviews and approves on a terminal; the host record and file agree; replay is idempotent` ([source](../packages/ui-server/tests/schedule-cli.test.ts)), (`the operator reviews and approves on a terminal; the host record and file agree; replay is idempotent`, `packages/ui-server/tests/schedule-cli.test.ts`)
- `no TTY or no affirmative answer means no grant` ([source](../packages/ui-server/tests/schedule-cli.test.ts)), (`no TTY or no affirmative answer means no grant`, `packages/ui-server/tests/schedule-cli.test.ts`)
- `a delegated credential proposes, cannot self-approve, and publishes after operator approval` ([source](../packages/ui-server/tests/schedule-cli.test.ts)), (`a delegated credential proposes, cannot self-approve, and publishes after operator approval`, `packages/ui-server/tests/schedule-cli.test.ts`)
- `cancel and due report exact envelopes and exit codes` ([source](../packages/ui-server/tests/schedule-cli.test.ts)), (`cancel and due report exact envelopes and exit codes`, `packages/ui-server/tests/schedule-cli.test.ts`)
- `unavailable, redirecting and malformed hosts exit 2 and never follow a redirect` ([source](../packages/ui-server/tests/schedule-cli.test.ts)), (`unavailable, redirecting and malformed hosts exit 2 and never follow a redirect`, `packages/ui-server/tests/schedule-cli.test.ts`)
- `matched receipts replay before clock checks; changed payloads conflict; expired proposals need a new key` ([source](../packages/ui-server/tests/schedule-service.test.ts)), (`matched receipts replay before clock checks; changed payloads conflict; expired proposals need a new key`, `packages/ui-server/tests/schedule-service.test.ts`)
- `the host refuses unsupported, broader or authority-bearing scope` ([source](../packages/ui-server/tests/schedule-service.test.ts)), (`the host refuses unsupported, broader or authority-bearing scope`, `packages/ui-server/tests/schedule-service.test.ts`)
- `list and due pages are bounded, ordered and use host-signed cursors bound to their query` ([source](../packages/ui-server/tests/schedule-service.test.ts)), (`list and due pages are bounded, ordered and use host-signed cursors bound to their query`, `packages/ui-server/tests/schedule-service.test.ts`)
- `interrupted publication fails closed, then reconciles to one published definition on retry or restart` ([source](../packages/ui-server/tests/schedule-service.test.ts)), (`interrupted publication fails closed, then reconciles to one published definition on retry or restart`, `packages/ui-server/tests/schedule-service.test.ts`)
- `edited, missing or symlinked definitions quarantine dispatch without rewriting the file` ([source](../packages/ui-server/tests/schedule-service.test.ts)), (`edited, missing or symlinked definitions quarantine dispatch without rewriting the file`, `packages/ui-server/tests/schedule-service.test.ts`)

**X — Session drafts.**

- `a saved draft survives a closed database and restores identically to a second login` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`a saved draft survives a closed database and restores identically to a second login`, `packages/ui-server/tests/drafts-http.test.ts`)
- `a different root's host shares no drafts, and its database does not know this host's logins` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`a different root's host shares no drafts, and its database does not know this host's logins`, `packages/ui-server/tests/drafts-http.test.ts`)
- `revocation denies reads and mutations, including one whose body was still arriving` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`revocation denies reads and mutations, including one whose body was still arriving`, `packages/ui-server/tests/drafts-http.test.ts`)
- `two devices saving one revision get one success and one typed conflict carrying the host's version` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`two devices saving one revision get one success and one typed conflict carrying the host's version`, `packages/ui-server/tests/drafts-http.test.ts`)
- `a retried key returns its receipt, a changed payload under it is refused, and tombstones stop stale writes` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`a retried key returns its receipt, a changed payload under it is refused, and tombstones stop stale writes`, `packages/ui-server/tests/drafts-http.test.ts`)
- `invalid, oversized and over-capacity requests leave the committed draft as it was` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`invalid, oversized and over-capacity requests leave the committed draft as it was`, `packages/ui-server/tests/drafts-http.test.ts`)
- `draft text and images never reach the request log` ([source](../packages/ui-server/tests/drafts-http.test.ts)), (`draft text and images never reach the request log`, `packages/ui-server/tests/drafts-http.test.ts`)
- `server_hello advertises draft storage with its limits beside the boolean capabilities` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`server_hello advertises draft storage with its limits beside the boolean capabilities`, `packages/ui-server/tests/drafts-send.test.ts`)
- `a delayed first-send acknowledgement keeps newer edits, and only that request can bind them to its session` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`a delayed first-send acknowledgement keeps newer edits, and only that request can bind them to its session`, `packages/ui-server/tests/drafts-send.test.ts`)
- `an accepted send consumes its current revision and that draft's images, nothing else` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`an accepted send consumes its current revision and that draft's images, nothing else`, `packages/ui-server/tests/drafts-send.test.ts`)
- `a queued follow-up consumes its session's draft when queued; another session's draft and a stale ref stay` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`a queued follow-up consumes its session's draft when queued; another session's draft and a stale ref stay`, `packages/ui-server/tests/drafts-send.test.ts`)
- `a refused message consumes nothing` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`a refused message consumes nothing`, `packages/ui-server/tests/drafts-send.test.ts`)
- `draft storage operations and a refused bind never start a turn` ([source](../packages/ui-server/tests/drafts-send.test.ts)), (`draft storage operations and a refused bind never start a turn`, `packages/ui-server/tests/drafts-send.test.ts`)
- `total host capacity refuses an upload or a growing save without dropping stored content` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`total host capacity refuses an upload or a growing save without dropping stored content`, `packages/ui-server/tests/drafts-store.test.ts`)
- `a save that drops an image to make room for text is measured after the drop` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`a save that drops an image to make room for text is measured after the drop`, `packages/ui-server/tests/drafts-store.test.ts`)
- `per-draft byte bound counts text and images together` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`per-draft byte bound counts text and images together`, `packages/ui-server/tests/drafts-store.test.ts`)
- `a dropped image is deleted with its revision; an unlisted upload waits an hour, then is swept` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`a dropped image is deleted with its revision; an unlisted upload waits an hour, then is swept`, `packages/ui-server/tests/drafts-store.test.ts`)
- `an upload receipt replays its id; a different image under the same key is refused` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`an upload receipt replays its id; a different image under the same key is refused`, `packages/ui-server/tests/drafts-store.test.ts`)
- `an upload retried after its bytes were swept stores them again under a usable id` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`an upload retried after its bytes were swept stores them again under a usable id`, `packages/ui-server/tests/drafts-store.test.ts`)
- `acceptance consumes only a matching, current, same-session revision` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`acceptance consumes only a matching, current, same-session revision`, `packages/ui-server/tests/drafts-store.test.ts`)
- `a revoked sender's acceptance consumes nothing` ([source](../packages/ui-server/tests/drafts-store.test.ts)), (`a revoked sender's acceptance consumes nothing`, `packages/ui-server/tests/drafts-store.test.ts`)
- `a client viewing a session gets that session's recorded reads, live and on request, and nothing else` ([source](../packages/ui-server/tests/attachment-reads-delivery.test.ts)), (`a client viewing a session gets that session's recorded reads, live and on request, and nothing else`, `packages/ui-server/tests/attachment-reads-delivery.test.ts`)

**J — Confirmed share intake.**

- `mounted share replay creates one untrusted thread, triage item and staging area` ([source](../packages/ui-server/tests/inbox-intake.test.ts)), (`mounted share replay creates one untrusted thread, triage item and staging area`, `packages/ui-server/tests/inbox-intake.test.ts`)
- `stages files under the staging dir with their bytes intact` ([source](../packages/ui-server/tests/share-routes.test.ts)), (`stages files under the staging dir with their bytes intact`, `packages/ui-server/tests/share-routes.test.ts`)
- `a body with no content-length is still capped while streaming` ([source](../packages/ui-server/tests/share-routes.test.ts)), (`a body with no content-length is still capped while streaming`, `packages/ui-server/tests/share-routes.test.ts`)
- `too many files is refused with the limit` ([source](../packages/ui-server/tests/share-routes.test.ts)), (`too many files is refused with the limit`, `packages/ui-server/tests/share-routes.test.ts`)
- `counts overlapping uploads before their first body-read await` ([source](../packages/ui-server/tests/share-routes.test.ts)), (`counts overlapping uploads before their first body-read await`, `packages/ui-server/tests/share-routes.test.ts`)
- `staging followed by a database failure rolls back work and compensates files before retry` ([source](../packages/ui-server/tests/inbox-intake.test.ts)), (`staging followed by a database failure rolls back work and compensates files before retry`, `packages/ui-server/tests/inbox-intake.test.ts`)

**L — Share-target fallback and interception.**

- `share-target network fallback leaves the cross-site request body unread before authentication` ([source](../packages/ui-server/tests/http-principal-boundaries.test.ts)), (`share-target network fallback leaves the cross-site request body unread before authentication`, `packages/ui-server/tests/http-principal-boundaries.test.ts`)
- `stashes a text share and redirects with its id` ([source](../packages/ui-sdk/tests/share-target.test.ts)), (`stashes a text share and redirects with its id`, `packages/ui-sdk/tests/share-target.test.ts`)
- `respondWith is called synchronously with the event` ([source](../packages/ui-sdk/tests/share-target.test.ts)), (`respondWith is called synchronously with the event`, `packages/ui-sdk/tests/share-target.test.ts`)

**E — Rendering.**

- `mounted renderer validates input and returns configured PNG/PDF bytes with protected headers` ([source](../packages/ui-server/tests/http-validation.test.ts)), (`mounted renderer validates input and returns configured PNG/PDF bytes with protected headers`, `packages/ui-server/tests/http-validation.test.ts`)
- `rejects a multibyte body over 5 MB even when its UTF-16 length is under the cap` ([source](../packages/ui-server/tests/render-routes.test.ts)), (`rejects a multibyte body over 5 MB even when its UTF-16 length is under the cap`, `packages/ui-server/tests/render-routes.test.ts`)

**G — Geometry validation and degradation.**

- `rejects a bad bbox before reaching the network` ([source](../packages/ui-server/tests/geo-route.test.ts)), (`rejects a bad bbox before reaching the network`, `packages/ui-server/tests/geo-route.test.ts`)
- `fetches once, then serves from disk` ([source](../packages/ui-server/tests/geo-route.test.ts)), (`fetches once, then serves from disk`, `packages/ui-server/tests/geo-route.test.ts`)
- `an outage is not cached, so it does not become permanent` ([source](../packages/ui-server/tests/geo-route.test.ts)), (`an outage is not cached, so it does not become permanent`, `packages/ui-server/tests/geo-route.test.ts`)
- `every response carries the attribution, including the empty ones` ([source](../packages/ui-server/tests/geo-route.test.ts)), (`every response carries the attribution, including the empty ones`, `packages/ui-server/tests/geo-route.test.ts`)
- `a view can force a finer tier than its size suggests` ([source](../packages/ui-server/tests/geo-route.test.ts)), (`a view can force a finer tier than its size suggests`, `packages/ui-server/tests/geo-route.test.ts`)

**Local roadblock report (internal #1672).**

`governance-roadblock-report.test.ts` covers a week of classified fixture turns,
exact count/token/cost/time rankings, authenticated access, malformed parameters,
unknown measurement coverage, complete-window aggregation, storage failures
and both backend tools' parity. `mounted internal router: GET /api/governance/roadblocks`
provides the real composition-root receipt. This endpoint remains internal;
the additive `query_activity` scope carries the supported agent contract.

**GV — Governance events.**

- `governance events reject unauthenticated requests` ([source](../packages/ui-server/tests/governance-events-http.test.ts)), (`governance events reject unauthenticated requests`, `packages/ui-server/tests/governance-events-http.test.ts`)
- `governance events filter by session, turn and kind, and page in id order` ([source](../packages/ui-server/tests/governance-events-http.test.ts)), (`governance events filter by session, turn and kind, and page in id order`, `packages/ui-server/tests/governance-events-http.test.ts`)
- `governance events refuse malformed parameters` ([source](../packages/ui-server/tests/governance-events-http.test.ts)), (`governance events refuse malformed parameters`, `packages/ui-server/tests/governance-events-http.test.ts`)
- `a governance event storage failure is a 500` ([source](../packages/ui-server/tests/governance-events-http.test.ts)), (`a governance event storage failure is a 500`, `packages/ui-server/tests/governance-events-http.test.ts`)
- `events survive the Activity span-detail prune` ([source](../packages/ui-server/tests/governance-events.test.ts)), (`events survive the Activity span-detail prune`, `packages/ui-server/tests/governance-events.test.ts`)
- `deleting a session deletes its events and only its events` ([source](../packages/ui-server/tests/governance-events.test.ts)), (`deleting a session deletes its events and only its events`, `packages/ui-server/tests/governance-events.test.ts`)

**N — Speech grants.**

- `mounted voice session and legacy token use only short-lived injected grants and preserve failures` ([source](../packages/ui-server/tests/http-discovery-voice.test.ts)), (`mounted voice session and legacy token use only short-lived injected grants and preserve failures`, `packages/ui-server/tests/http-discovery-voice.test.ts`)

**W — WebSocket admission.**

- `real WebSocket admission rejects origin, authentication and capacity before upgrading` ([source](../packages/ui-server/tests/http-websocket-admission.test.ts)), (`real WebSocket admission rejects origin, authentication and capacity before upgrading`, `packages/ui-server/tests/http-websocket-admission.test.ts`)

**Z — Object-only validation and retained defaults.**

The following mounted checks each run for null, array, string, number and boolean
JSON, using successful owner login/capture and populated credential stores:

- `password login rejects NAME with a JSON client error`
  (`password login rejects`, `packages/ui-server/tests/http-object-bodies.test.ts`).
- `owner passkey registration rejects NAME before storing a credential`
  (`owner passkey registration rejects`, `packages/ui-server/tests/http-object-bodies.test.ts`).
- `owner passkey rename rejects NAME without clearing its label`
  (`owner passkey rename rejects`, `packages/ui-server/tests/http-object-bodies.test.ts`).
- `capture rejects NAME before CLI dispatch or content writes`
  (`capture rejects`, `packages/ui-server/tests/http-object-bodies.test.ts`).

`capture refuses %s before CLI dispatch` checks malformed JSON and invalid
content/type/title/tags with nonempty CLI and file observations
(`capture refuses`, `packages/ui-server/tests/http-object-bodies.test.ts`).
`valid rename objects retain normalization and omitted-label clearing`
preserves the management default
(`valid rename objects retain normalization and omitted-label clearing`,
`packages/ui-server/tests/http-object-bodies.test.ts`).
`valid capture fields reach the actual CLI adapter unchanged` and
`empty optional capture values retain CLI defaults` preserve valid inputs
(`valid capture fields reach the actual CLI adapter unchanged`,
`packages/ui-server/tests/http-object-bodies.test.ts`),
(`empty optional capture values retain CLI defaults`,
`packages/ui-server/tests/http-object-bodies.test.ts`).

The mounted voice keyterm and pronunciation reads assert nonempty cached
values in their individual receipt tests. Speech grant checks exercise both
successful short-lived tokens and provider refusal through an injected HTTP
transport; they never call a speech service.

## Inventory, middleware and internal paths

- `real app method/path inventory equals the complete classified HTTP specification` ([source](../packages/ui-server/tests/http-inventory.test.ts)), (`real app method/path inventory equals the complete classified HTTP specification`, `packages/ui-server/tests/http-inventory.test.ts`)
- `implicit HEAD preserves every ordinary GET handler's status and headers while suppressing its body` ([source](../packages/ui-server/tests/http-inventory.test.ts)), (`implicit HEAD preserves every ordinary GET handler's status and headers while suppressing its body`, `packages/ui-server/tests/http-inventory.test.ts`)
- `configured CORS preflight runs before authentication and refuses unapproved origins` ([source](../packages/ui-server/tests/http-inventory.test.ts)), (`configured CORS preflight runs before authentication and refuses unapproved origins`, `packages/ui-server/tests/http-inventory.test.ts`)
- `conditional SPA fallback serves deep links, preserves API precedence and reports a missing index` ([source](../packages/ui-server/tests/http-inventory.test.ts)), (`conditional SPA fallback serves deep links, preserves API precedence and reports a missing index`, `packages/ui-server/tests/http-inventory.test.ts`)
- `conditional static middleware serves existing assets before the SPA fallback` ([source](../packages/ui-server/tests/http-inventory.test.ts)), (`conditional static middleware serves existing assets before the SPA fallback`, `packages/ui-server/tests/http-inventory.test.ts`)

The [classified inventory](http-api.md#inventory-and-selection) includes the
supported and internal endpoints and the conditional internal SPA fallback. Exact runtime equality
rejects an undocumented handler. Wildcard middleware is counted separately:
global security/observability, `/api` origin/CORS/authentication, owner guards,
poke method refusal and conditional static assets. HEAD dispatch suppresses
the body; configured OPTIONS preflight is tested before authentication, with
unconfigured and denied-origin controls.

The `mounted internal router: GET PATH` tests reach pi-auth, web-search, apify,
tool-permissions, skills, graph and vpn-check through the real app and require
successful JSON responses (`mounted internal router:`,
`packages/ui-server/tests/http-internal-mounts.test.ts`). The inventory
accounts for every other internal method/path without making a raw payload
compatibility promise.


The module Settings router has a mounted real-CLI check in
[module-settings-http.test.ts](../packages/ui-server/tests/module-settings-http.test.ts).
It verifies live delegated-principal reads and saves, schema errors, revisions,
revocation, the saved-settings action and exact commit paths. Draft preview is
read-only; module state and migration remain separate transactions. These
editor routes are classified internal, while the module CLI and JSON source
formats retain their integration guarantees.

## Mutation evidence and limits

The baseline coverage [PR #803](https://github.com/schlessera/brain-kit/pull/803)
records handler removals across its 28 mounted router
and direct-handler families, plus unclassified-route, validation, owner,
static-middleware, SDK renewal, unread-body, discovery-failure, short-lived-token
and WebSocket scheme mutations. Each receipt identifies the runtime assertion
that failed and restores the source afterward. Status and WebSocket controls
also demonstrate that the previous guard-only/HTTP-status tests can remain
green with those handlers removed.

The separate gaps recorded in the specification remain authoritative:
[#702](https://github.com/schlessera/brain-kit/issues/702) covers nullable CLI
tags, and [#693](https://github.com/schlessera/brain-kit/issues/693) covers public
React health/sync helpers. The delivered #692 rounding and #694 object-validation
repairs are covered by R and Z. A nonempty 0.5 rollup fixture alone proves that
the mounted aggregate reads stored accounting; R's higher-precision fixtures
provide the distinct rounding evidence. This coverage does not redefine those
promises or claim implementation of the separately delivered repairs.

The imported-track internal transports have successful real-app mounting checks
in [http-internal-mounts.test.ts](../packages/ui-server/tests/http-internal-mounts.test.ts):
`mounted internal track handler: POST /api/track-upload` and
`mounted internal track handler: GET /api/tracks`. Both observe nonempty canonical
track measurements and unchanged original bytes; the composer transport creates
no inbox thread. Detailed parser/intake/containment checks live in
[track-intake.test.ts](../packages/ui-server/tests/track-intake.test.ts).

**R** — [selectable-dictation.test.ts](../packages/ui-server/tests/selectable-dictation.test.ts) covers exact provider selection, settings revisions/authority and held mint/upload binding; [saved-transcription.test.ts](../packages/ui-server/tests/saved-transcription.test.ts): concurrent real-route claims/retries, server hashes, body caps, account access, terminal outcomes, tombstones and keyless provider transport.

**LV — Live-conversation service default.** [live-provider-selection.test.ts](../packages/ui-server/tests/live-provider-selection.test.ts) covers the owner-only write guard (403 with an empty body for a delegated principal, before body validation), revisions under concurrent writes, unknown ids, persistence in the settings store, the `live_settings` broadcast and that a save opens no provider.

**VP — Live-conversation personas.** [live-personas.test.ts](../packages/ui-server/tests/live-personas.test.ts) covers the file codec, the empty 403 for agent, system and anonymous callers, revision conflicts, creation limits, the selection key and its delete ordering, Start resolution and a linked persona directory; [live-persona-host.test.ts](../packages/ui-server/tests/live-persona-host.test.ts) covers hello, the `live_persona` push and the frozen Start through the real socket handlers.

**RV — User history restoration.** `turn-revert.test.ts` exercises raw restoration,
Undo, partial conflicts, operation identity, authorization, original voice and
cross-session refusal, and observed quarantine restoration on real SQLite and
files. `revert-gate.test.ts` proves old-turn maintenance/new-turn queue order;
`revert-files.test.ts` proves binary/mode comparison and descriptor parent identity.
The real Chrome `turn-journal-runtime.test.ts` exercises whole-turn review,
reading focus/Escape, waiting and partial receipts, Undo and lost-response readback.

ST: [Cached hierarchy, union areas and query paging](../packages/ui-server/tests/storage-tree.test.ts),
[Storage route authorization and mounted scans](../packages/ui-server/tests/storage-routes.test.ts),
[real public-reader/store union and paging](../packages/ui-server/tests/storage-collection.test.ts),
[exact metadata roots](../packages/ui-server/tests/storage-metadata.test.ts), and
[bounded index evidence](../packages/core/tests/storage-references.test.ts).

SM: [mounted maintenance authority and body limits](../packages/ui-server/tests/storage-maintenance-routes.test.ts),
[durable identity, real process death, cancellation and owner reports](../packages/ui-server/tests/storage-maintenance.test.ts),
[real credential-free workers, retained pins and output termination](../packages/ui-server/tests/storage-maintenance-owners.test.ts),
and [real Git history preservation and a full private tmpfs](../packages/core/tests/storage-pack.test.ts).
Existing [inbox unwind](../packages/ui-server/tests/inbox-unwind.test.ts) and
[resolution](../packages/ui-server/tests/inbox-resolve.test.ts) tests retain live
settlement and unacknowledged staging protections.

SG: [Storage guidance](../packages/ui-server/tests/storage-guidance.test.ts)
checks real mounted owner/agent/revocation boundaries, named output, no scan on
read, actual background collection and operational export/restore suppression.
[Native scan tests](../packages/ui-server/tests/storage-shared-scan.test.ts)
exercise two processes, cancellation, cache failure and parent SIGKILL.
[Delivery tests](../packages/ui-server/tests/storage-notify.test.ts) use the
existing injected transport, including concurrent native senders and SIGKILL
after dispatch entry; they never contact a push provider.

SE: [Storage events](../packages/ui-server/tests/storage-events.test.ts) checks
the mounted absent, delegated and revoked callers, invalid queries, per-principal
maintenance receipts, identity filtering and `since` paging, and drives real
history flushes and maintenance runs for episode times, restart durability,
per-kind limits and the worst-case response size.

CD: [Chat deletion on a real file-backed writer](../packages/ui-server/tests/chat-deletion.test.ts)
covers per-store removal against a whole-database marker scan, unrelated chat and
unbound draft controls, replay refusal, honest partial/unknown outcomes, restart
reconciliation, and the endpoint's owner, agent, ambient, foreign, stale and revoked
cases. [The WebSocket host test](../packages/ui-server/tests/ws-chat-deletion.test.ts)
covers busy refusal, a resume held across retirement, admission and recovery refusal
and targeted `chat_retired` delivery. The same file covers the read-only operation
lookup (#3455): the owner's receipt, partial progress, a restart and a retry, one
byte-identical `not_admitted` for unknown, foreign, refused, agent and ambient
callers, a read admitting and cleaning nothing, and revocation during the read;
[the real-host test](../packages/ui-server/tests/chat-deletion-http.test.ts) repeats
the owner, foreign, agent and unknown answers through `createApp` and cookies.

GD: [Google disconnect on a real file-backed writer](../packages/ui-server/tests/google-disconnect.test.ts)
drives the real credential, Gmail tools, read approvals, governance audit lines,
Activity recorder and chat-deletion lifecycle, calling `createGoogleDisconnect`
and the route handlers directly (not through `createApp`): the marker each result
writes first; the purge of every G1b store, seeded through those paths and for
one chat by direct rows, against a whole-database scan of `ui.db` that includes
every Activity table for the thread id, its subject and Google's read dialog;
marked chats deleted unless kept, kept and unmarked chats compared row for row; a
stale preview; a held Google answer, a held mark and a pending read card during
confirm; calls refused after it until a new grant; an unfinished deletion
continued by the next confirm; a failed, keyless or unreadable-record revocation
that still purges; a refresh in flight that keeps nothing; the restriction a
refused refresh keeps across a restart; and the routes' owner, unauthenticated,
media-type and invalid-body cases. It does not scan the turn journal's database,
native history files or the coordinator's card list.

The safety read additionally runs real password-authenticated loopback HTTP/WS
fixtures in `packages/ui-server/tests/safety-history.test.ts`, including stale
cursors, revocation/retirement after a held read and independent A/B/C records.

**NG — Session network grants.** [network-approval-scopes.test.ts](../packages/ui-server/tests/network-approval-scopes.test.ts)
exercises `once`, `origin` and `session` grants, new-class suspension,
`network.deny` and voice precedence, managed GitHub acquisition isolation, and
mounted `GET /api/sessions/:id/network-grants` /
`DELETE /api/sessions/:id/network-grants/:grantId` listing, revocation and
cross-session/unauthorized refusal.

Checkout receipt behavior is covered by `code-change-receipt.test.ts` (real Git,
owned endpoints, sandbox denial, crash recovery),
`code-change-history-runtime.test.ts` (mounted owner effects, idempotent
reconciliation and conflicts), and the code-history case in
`turn-journal-runtime.test.ts` (real browser history controls, confirmation and
conflict endpoints). Native UID qualification is in
`scripts/native-proof/code-change-receipts.ts`.
