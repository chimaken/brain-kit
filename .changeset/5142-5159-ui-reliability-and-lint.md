---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

Fix UI reliability and touch-target regressions, and extend oxlint React rules to `ui-kit`:

- Guard safety review outcomes and future-rule preparation per scope in `ChatPolicyControl` / `ReviewRow` so a settling review from a prior chat cannot overwrite the active chat's outcomes (#5142).
- Await `MediaRecorder`'s final `dataavailable`/`stop` before sending Deepgram `Finalize`/`CloseStream`, and settle `drainAndStop()` promptly on mid-drain WebSocket close (#5143).
- Await `storage.put` for `sent: true` and learned `turnId` before transmitting answers in `answer-delivery`, with cancellation/epoch/disposal guards and proportionate fall-through on storage write failure (#5144).
- Enable oxlint's React ruleset on `packages/ui-kit/**` and fix all 9 `react/immutability` violations in `packages/ui-kit/src/` (#5156).
- Move `.bk-ask-group` 44 px touch-target rules from `packages/ui-kit/src/theme.css` to `packages/ui-kit/src/tokens.css` so `ui-react` preserves 44 px grouped ask targets (#5159).
