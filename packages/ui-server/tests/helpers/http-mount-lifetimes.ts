/**
 * Exact exercised branches, not HTTP-method assumptions. Every authenticated
 * shared read touches only its own newly minted principal (last_seen_at).
 * No shared consumer reads principal counts, activity ownership or telemetry.
 * The remaining seed, config, files and providers are immutable for this group.
 * New routes must choose a lifetime explicitly; the mount test checks coverage.
 */
export const mountLifetimes: Record<string, { shared: boolean; effects: string }> = {
  "GET /api/storage/history": {
    shared: false,
    effects:
      "Storage history and warning state share the app collector lifetime; preserve independently empty initial state.",
  },
  "GET /api/storage/guidance": {
    shared: false,
    effects:
      "Storage history and warning state share the app collector lifetime; preserve independently empty initial state.",
  },
  "GET /api/storage/events": {
    shared: false,
    effects:
      "Storage events share the app collector and maintenance lifetime; preserve independently empty initial state.",
  },
  "GET /api/storage/removals": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "POST /api/storage/removals/inspection": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "POST /api/storage/removals/reviews": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "POST /api/storage/removals/undo-reviews": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "POST /api/storage/removals": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "GET /api/storage/removals/:id": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "DELETE /api/storage/removals/:id": {
    shared: false,
    effects:
      "Removal inspection, retained review/receipt state or effects; preserve a fresh owner, ledger and cleanup lifetime.",
  },
  "GET /api/storage/maintenance": {
    shared: false,
    effects:
      "Maintenance admission, durable receipts or owner execution; preserve fresh operation state, CLI log and cleanup lifetime.",
  },
  "POST /api/storage/maintenance": {
    shared: false,
    effects:
      "Maintenance admission, durable receipts or owner execution; preserve fresh operation state, CLI log and cleanup lifetime.",
  },
  "GET /api/storage/maintenance/:id": {
    shared: false,
    effects:
      "Maintenance admission, durable receipts or owner execution; preserve fresh operation state, CLI log and cleanup lifetime.",
  },
  "DELETE /api/storage/maintenance/:id": {
    shared: false,
    effects:
      "Maintenance admission, durable receipts or owner execution; preserve fresh operation state, CLI log and cleanup lifetime.",
  },
  "GET /api/storage": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "POST /api/storage/scans": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "DELETE /api/storage/scans/:id": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "GET /api/storage/scans/:id/entries": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "GET /api/storage/scans/:id/tree": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "GET /api/storage/scans/:id/entries/:entryId/references": {
    shared: false,
    effects:
      "Storage scan admission, snapshot identity or expiry; preserve fresh observation, capacity and cancellation state.",
  },
  "GET /api/health": {
    shared: true,
    effects: "SQLite liveness read; public, no principal resolution.",
  },
  "GET /api/hygiene/review": {
    shared: true,
    effects: "Reads the idle review singleton; no command or hygiene CLI.",
  },
  "POST /api/hygiene/review": {
    shared: false,
    effects: "Review command/preview may update DB and dispatch CLI work; fresh review state.",
  },
  "GET /api/hygiene/review/details/:itemId": {
    shared: true,
    effects: "Reads one stored Action and recorded host facts; no assessment, CLI or write.",
  },
  "POST /api/hygiene/review/preview": {
    shared: false,
    effects: "Review command/preview may update DB and dispatch CLI work; fresh review state.",
  },
  "GET /api/status": {
    shared: false,
    effects:
      "Reads runtime/subscription/telemetry or reruns native probes; fresh caches and recorded startup.",
  },
  "POST /api/status/safety-recording/recover": {
    shared: false,
    effects: "Runs owner safety-recording recovery against this app's database; fresh state.",
  },
  "POST /api/status/worker-host": {
    shared: false,
    effects:
      "Reads runtime/subscription/telemetry or reruns native probes; fresh caches and recorded startup.",
  },
  "POST /api/auth/login": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "POST /api/auth/logout": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "GET /api/auth/methods": {
    shared: true,
    effects: "Reads passkey availability; no challenge or login attempt.",
  },
  "POST /api/auth/passkey/login-options": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "POST /api/auth/passkey/login-verify": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "POST /api/auth/passkey/register-options": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "POST /api/auth/passkey/register-verify": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "GET /api/auth/passkey/list": {
    shared: true,
    effects: "Reads the immutable credential seed; no ceremony.",
  },
  "PUT /api/auth/passkey/:id": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "DELETE /api/auth/passkey/:id": {
    shared: false,
    effects:
      "Auth ceremony, rate-limit/challenge state, credential write or logout/revocation; fresh auth and host state.",
  },
  "GET /api/auth/principals": {
    shared: false,
    effects:
      "Principal count, minting or revocation; requires the sole seeded owner and fresh host authorization state.",
  },
  "POST /api/auth/principals": {
    shared: false,
    effects:
      "Principal count, minting or revocation; requires the sole seeded owner and fresh host authorization state.",
  },
  "DELETE /api/auth/principals/:id": {
    shared: false,
    effects:
      "Principal count, minting or revocation; requires the sole seeded owner and fresh host authorization state.",
  },
  "GET /api/auth/principals/:id/reference-grants": {
    shared: false,
    effects: "Reference grant records of a seeded principal; fresh grant and principal state.",
  },
  "POST /api/auth/principals/:id/reference-grants": {
    shared: false,
    effects: "Reference grant records of a seeded principal; fresh grant and principal state.",
  },
  "DELETE /api/auth/principals/:id/reference-grants/:grantId": {
    shared: false,
    effects: "Reference grant records of a seeded principal; fresh grant and principal state.",
  },
  "GET /api/brain/search": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "GET /api/brain/list": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "GET /api/brain/briefing": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "GET /api/brain/stats": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "GET /api/brain/stats/history": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "POST /api/brain/add": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "POST /api/brain/index": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "POST /api/brain/sync": {
    shared: false,
    effects:
      "Real CLI dispatch, worker admission, diagnostics and possible files/keyterms/SSE work; fresh log and native boundary.",
  },
  "GET /api/files/content": {
    shared: true,
    effects: "Reads the immutable arrival file; no edit or wikilink cache.",
  },
  "GET /api/activity/runs": {
    shared: false,
    effects:
      "Activity reads retain the original same-principal span/rollup seed and fresh maintenance lifetime.",
  },
  "GET /api/activity/runs/:runId": {
    shared: false,
    effects:
      "Activity reads retain the original same-principal span/rollup seed and fresh maintenance lifetime.",
  },
  "GET /api/activity/rollups": {
    shared: false,
    effects:
      "Activity reads retain the original same-principal span/rollup seed and fresh maintenance lifetime.",
  },
  "GET /api/activity/stats": {
    shared: false,
    effects:
      "Activity reads retain the original same-principal span/rollup seed and fresh maintenance lifetime.",
  },
  "GET /api/activity/turn-timings/summary": {
    shared: false,
    effects: "Reads the owner's lifecycle records against a fresh Activity database.",
  },
  "POST /api/internal/inbox/poke": {
    shared: false,
    effects: "Internal auth/worker lifecycle boundary; retain fresh unconfigured case.",
  },
  "GET /api/models": {
    shared: false,
    effects:
      "Registry/profile/pricing caches, hidden settings or refresh; fresh registry despite static fixture provider.",
  },
  "PUT /api/models/hidden": {
    shared: false,
    effects:
      "Registry/profile/pricing caches, hidden settings or refresh; fresh registry despite static fixture provider.",
  },
  "POST /api/models/refresh": {
    shared: false,
    effects:
      "Registry/profile/pricing caches, hidden settings or refresh; fresh registry despite static fixture provider.",
  },
  "GET /api/providers": {
    shared: false,
    effects:
      "Registry/profile/pricing caches, hidden settings or refresh; fresh registry despite static fixture provider.",
  },
  "GET /api/sessions/:id/code-changes": {
    shared: false,
    effects:
      "Independent session seed or principal-scoped draft preference and durable next-admission code access.",
  },
  "PUT /api/sessions/:id/code-changes": {
    shared: false,
    effects:
      "Independent session seed or principal-scoped draft preference and durable next-admission code access.",
  },
  "GET /api/drafts/:id/code-changes": {
    shared: false,
    effects:
      "Independent session seed or principal-scoped draft preference and durable next-admission code access.",
  },
  "PUT /api/drafts/:id/code-changes": {
    shared: false,
    effects:
      "Independent session seed or principal-scoped draft preference and durable next-admission code access.",
  },
  "GET /api/sessions/:id/profile": {
    shared: false,
    effects:
      "Session catalog seed or draft preference and governed-policy facts; preserve independent seed and policy lifetime.",
  },
  "PUT /api/sessions/:id/profile": {
    shared: false,
    effects:
      "Session catalog seed or draft preference and governed-policy facts; preserve independent seed and policy lifetime.",
  },
  "GET /api/drafts/:id/profile": {
    shared: false,
    effects:
      "Session catalog seed or draft preference and governed-policy facts; preserve independent seed and policy lifetime.",
  },
  "PUT /api/drafts/:id/profile": {
    shared: false,
    effects:
      "Session catalog seed or draft preference and governed-policy facts; preserve independent seed and policy lifetime.",
  },
  "GET /api/sessions": {
    shared: false,
    effects:
      "History/list/recovery reconciliation, pending listings, or revert admission; fresh host/catalog and task state.",
  },
  "GET /api/drafts": {
    shared: true,
    effects: "Reads empty drafts; no save, cleanup sweep or attachment staging.",
  },
  "GET /api/drafts/:draftId": {
    shared: true,
    effects: "Missing draft read only; no save or cleanup sweep.",
  },
  "PUT /api/drafts/:draftId": {
    shared: false,
    effects:
      "Draft writes/receipts/cleanup, attachment staging or binding; fresh database and filesystem.",
  },
  "POST /api/drafts/:draftId/attachments": {
    shared: false,
    effects:
      "Draft writes/receipts/cleanup, attachment staging or binding; fresh database and filesystem.",
  },
  "DELETE /api/drafts/:draftId": {
    shared: false,
    effects:
      "Draft writes/receipts/cleanup, attachment staging or binding; fresh database and filesystem.",
  },
  "POST /api/drafts/:draftId/files": {
    shared: false,
    effects:
      "Composer original upload: pool reservation, receipt, file record and published bytes; fresh database and filesystem.",
  },
  "POST /api/markup/:requestId": {
    shared: true,
    effects:
      "No open markup request: refused before the body is read; no coordinator, file or database change.",
  },
  "GET /api/markup/:requestId/source": {
    shared: true,
    effects: "No open markup request: refused before any source read.",
  },
  "GET /api/attachments/:fileId": {
    shared: true,
    effects: "Unknown attachment read only; no upload, sweep, reference change or file read.",
  },
  "POST /api/drafts/:draftId/bind": {
    shared: false,
    effects:
      "Draft writes/receipts/cleanup, attachment staging or binding; fresh database and filesystem.",
  },
  "GET /api/sessions/:id": {
    shared: false,
    effects:
      "History/list/recovery reconciliation, pending listings, or revert admission; fresh host/catalog and task state.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert/plan": {
    shared: true,
    effects: "Missing journal returns before filesystem selection or work admission.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert": {
    shared: true,
    effects: "No receipt rows; returns before interrupted-operation reconciliation.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/revert/:operationId": {
    shared: true,
    effects: "Missing receipt returns before interrupted-operation reconciliation.",
  },
  "POST /api/chat-deletions": {
    shared: false,
    effects:
      "Chat retirement admission and store cleanup; fresh host/catalog and retirement ledger.",
  },
  "GET /api/chat-deletions/:operationId": {
    shared: true,
    effects:
      "Reads the retirement ledger only; an unknown operation writes, admits and cleans nothing.",
  },
  "GET /api/google/disconnect": {
    shared: true,
    effects:
      "Probes the unconfigured Google home and reads the chat markers; writes and sends nothing.",
  },
  "POST /api/google/disconnect": {
    shared: false,
    effects:
      "Disconnect may revoke, remove the Google home's files, purge Google stores and retire chats; fresh host and catalog.",
  },
  "POST /api/sessions/:sessionId/turns/:turnId/revert": {
    shared: false,
    effects:
      "History/list/recovery reconciliation, pending listings, or revert admission; fresh host/catalog and task state.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal": {
    shared: true,
    effects: "Missing journal row returns before retained-object access.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/preview": {
    shared: true,
    effects: "Missing journal returns before object reads or leases.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/:sequence/:side": {
    shared: true,
    effects: "Missing journal returns before streaming or read leases.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/code/preview": {
    shared: false,
    effects: "Owned endpoint previews acquire a read lease and maintenance worker.",
  },
  "POST /api/sessions/:sessionId/turns/:turnId/journal/code/revert": {
    shared: false,
    effects: "Owner mutation drains writers and records a durable effect identity.",
  },
  "GET /api/sessions/:sessionId/turns/:turnId/journal/code/revert/:id": {
    shared: false,
    effects: "Principal-scoped operation reconciliation.",
  },
  "GET /api/journal/configuration-coverage": {
    shared: true,
    effects: "Reads the journal's turn and set rows only; no write, lease or object access.",
  },
  "GET /api/sessions/:id/safety": {
    shared: false,
    effects:
      "Bounded principal/generation-scoped safety snapshots and cursors; fresh host reader and exact unavailable legacy fixture.",
  },
  "POST /api/sessions/:id/safety/reviews/prepare": {
    shared: false,
    effects:
      "Owner-authenticated preparation can reserve a durable request/receipt; fresh history, writer and capacity state.",
  },
  "POST /api/sessions/:id/safety/reviews/:requestId/commit": {
    shared: false,
    effects:
      "Individual verdicts and replay use durable request/decision state; fresh history, writer and authority.",
  },
  "POST /api/sessions/:id/safety/reviews/future/prepare": {
    shared: false,
    effects:
      "Combined owner review reads durable policy, request and decision state; fresh authority, history and publisher lifetime.",
  },
  "POST /api/sessions/:id/safety/reviews/future/commit": {
    shared: false,
    effects:
      "Combined owner review reads durable policy, request and decision state; fresh authority, history and publisher lifetime.",
  },
  "POST /api/sessions/:id/safety/reviews/future/status": {
    shared: false,
    effects:
      "Combined owner review reads durable policy, request and decision state; fresh authority, history and publisher lifetime.",
  },
  "GET /api/sessions/:id/attachment-reads": {
    shared: true,
    effects:
      "Reads recorded attachment reads of an unknown session only; no read, record, reference change or backend.",
  },
  "GET /api/sessions/:id/network-grants": {
    shared: true,
    effects: "Reads active standing network grants of the seeded session only; no mutation.",
  },
  "DELETE /api/sessions/:id/network-grants/:grantId": {
    shared: false,
    effects:
      "Network grant revocation records a governance event and broadcasts updates; fresh session/database state.",
  },
  "GET /api/sessions/:id/recovery": {
    shared: false,
    effects:
      "History/list/recovery reconciliation, pending listings, or revert admission; fresh host/catalog and task state.",
  },
  "GET /api/push/public-key": {
    shared: false,
    effects: "GET lazily creates VAPID keys in SQLite; retain fresh first-use semantics.",
  },
  "GET /api/push/subscriptions": {
    shared: true,
    effects: "Reads only the new owner's empty subscription set.",
  },
  "POST /api/push/subscribe": {
    shared: false,
    effects: "Subscription writes and notification ownership; fresh subscription state.",
  },
  "POST /api/push/unsubscribe": {
    shared: false,
    effects: "Subscription writes and notification ownership; fresh subscription state.",
  },
  "POST /api/queue": {
    shared: false,
    effects: "Intake/thread writes or share staging; fresh DB/files and background work.",
  },
  "POST /api/share": {
    shared: false,
    effects: "Intake/thread writes or share staging; fresh DB/files and background work.",
  },
  "POST /api/schedules/proposals": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "POST /api/schedules/proposals/:id/approve": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "POST /api/schedules": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "GET /api/schedules": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "POST /api/schedules/:id/cancel": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "POST /api/schedules/:id/reconcile": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "GET /api/schedules/due": {
    shared: false,
    effects:
      "Schedule state, due evaluation, receipts and Git/policy reads; conservative fresh service/native boundary.",
  },
  "POST /share-target": {
    shared: false,
    effects: "Independent unauthenticated share fallback; retain fresh app.",
  },
  "POST /api/render": {
    shared: false,
    effects: "Renderer-availability boundary; retain fresh absent-renderer configuration.",
  },
  "GET /api/geo/coastline": {
    shared: false,
    effects:
      "GET consults filesystem cache and in-flight map even with coastline disabled; fresh cache.",
  },
  "GET /api/voice/providers": {
    shared: true,
    effects: "Reads fixed provider registry and default settings; never mints.",
  },
  "GET /api/voice/personas": {
    shared: false,
    effects: "Reads persona files and refreshes the in-process persona status.",
  },
  "POST /api/voice/personas": {
    shared: false,
    effects: "Creates a persona file under _voice/personas in a fresh brain.",
  },
  "GET /api/voice/personas/:id": {
    shared: false,
    effects: "Reads the built-in Standard persona without writes.",
  },
  "PUT /api/voice/personas/:id": {
    shared: false,
    effects: "Refuses to replace the read-only Standard persona.",
  },
  "DELETE /api/voice/personas/:id": {
    shared: false,
    effects: "Refuses to delete a missing persona.",
  },
  "GET /api/settings/voice": {
    shared: false,
    effects:
      "Reads the live-service default and persona selection and refreshes the in-process persona status.",
  },
  "PUT /api/settings/voice": {
    shared: false,
    effects:
      "Writes the revisioned live-service default and persona selection on a fresh database.",
  },
  "GET /api/voice/dictation/settings": {
    shared: true,
    effects: "Reads default dictation settings without writes.",
  },
  "PUT /api/voice/dictation/settings": {
    shared: false,
    effects: "Writes revisioned dictation settings on a fresh database.",
  },
  "GET /api/voice/capabilities": {
    shared: true,
    effects: "Reads fixed webspeech capabilities; no provider call or token.",
  },
  "GET /api/voice/recordings/:recordingId/transcription": {
    shared: false,
    effects:
      "Account-key initialization, transcription receipts and provider/timer paths; fresh account and recording state.",
  },
  "PUT /api/voice/recordings/:recordingId/transcription": {
    shared: false,
    effects:
      "Account-key initialization, transcription receipts and provider/timer paths; fresh account and recording state.",
  },
  "DELETE /api/voice/recordings/:recordingId/transcription": {
    shared: false,
    effects:
      "Account-key initialization, transcription receipts and provider/timer paths; fresh account and recording state.",
  },
  "POST /api/voice/session": {
    shared: false,
    effects: "Keyterms cache/files, provider session or token path; fresh cache/provider context.",
  },
  "POST /api/voice/token": {
    shared: false,
    effects: "Keyterms cache/files, provider session or token path; fresh cache/provider context.",
  },
  "GET /api/voice/keyterms": {
    shared: false,
    effects: "Keyterms cache/files, provider session or token path; fresh cache/provider context.",
  },
  "GET /api/governance/events": {
    shared: true,
    effects: "Reads empty governance events; no recorder or cursor mutation.",
  },
  "GET /api/voice/overrides": {
    shared: false,
    effects: "Keyterms cache/files, provider session or token path; fresh cache/provider context.",
  },
};
