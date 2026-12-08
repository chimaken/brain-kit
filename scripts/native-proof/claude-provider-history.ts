/**
 * Provider-history guard for captured Claude native exchanges (#4420).
 *
 * Kept separate from `claude-inference.ts` because `tests/helpers/provider-history.ts`
 * imports `bun:test` (`expect`), so it must only be loaded by test processes
 * (`hosted-app.test.ts` and unit tests), never by the plain `bun` app child.
 */
import { expect } from "bun:test";
import {
  bytes,
  discoveredToolNames,
  history,
  identical,
  noInternalNotes,
  providerTools,
  sentMessages,
  system,
  withoutMessageCacheControls,
  type HistoryCapture,
} from "../../tests/helpers/provider-history.js";
import type { ClaudeCapturedExchange, ClaudeProviderHistorySummary } from "./claude-inference.js";

/**
 * Enforce the provider-history guard across captured Claude native exchanges (#4420):
 * - previously sent tool definitions preserve exact bytes and relative order,
 * - newly added tools are limited to valid referenced deferred discoveries,
 * - system prompt and earlier messages preserve the documented append-only prefix,
 * - raw wire encoding changes only on single-text-block system breakpoint carriers (#4324),
 * - at least one consecutive exchange pair is verified,
 * - no internal host notes enter the provider-facing conversation.
 */
export function verifyClaudeProviderHistory(
  exchanges: readonly ClaudeCapturedExchange[],
  auxiliaryExchanges = 0,
): ClaudeProviderHistorySummary {
  const mainExchanges = exchanges.filter((exchange) => exchange.main);
  if (mainExchanges.length === 0) {
    throw Error("CLAUDE_PROVIDER_HISTORY_NO_MAIN_EXCHANGES");
  }
  const byConversation = new Map<string, ClaudeCapturedExchange[]>();
  for (const exchange of mainExchanges) {
    const group = byConversation.get(exchange.conversationKey) ?? [];
    group.push(exchange);
    byConversation.set(exchange.conversationKey, group);
  }
  let pairsChecked = 0;
  const deferredDiscoveries = new Set<string>();
  for (const [conversationKey, group] of byConversation) {
    const capture: HistoryCapture = { sessions: [], exchanges: group, appends: [] };
    noInternalNotes(capture);
    for (let index = 0; index + 1 < group.length; index++) {
      const prev = group[index]!;
      const next = group[index + 1]!;
      const label = `${conversationKey}#${index}->${index + 1}`;
      providerTools(prev, next, label);
      identical(system(prev), system(next), `${label}: system`);
      history(prev, next);
      // #4324: raw wire bytes of earlier messages may only differ on breakpoint
      // placement or a system single-text-block carrier dropping to plain string.
      const prevSent = sentMessages(prev);
      const nextSent = sentMessages(next);
      for (let i = 0; i < prevSent.length; i++) {
        const sent = prevSent[i];
        const resent = nextSent[i];
        if (bytes(sent) === bytes(resent)) continue;
        if (
          bytes(withoutMessageCacheControls([sent])) ===
          bytes(withoutMessageCacheControls([resent]))
        )
          continue;
        expect(sent.role, `${label}: ONLY_A_SYSTEM_MESSAGE_CHANGES_ENCODING`).toBe("system");
        expect(sent.content, `${label}: CARRIER_IS_SINGLE_TEXT_BLOCK`).toEqual([
          { type: "text", text: expect.any(String), cache_control: expect.anything() },
        ]);
        expect(resent, `${label}: EXACT_CARRIER_TO_STRING_ONLY`).toEqual({
          ...sent,
          content: sent.content[0].text,
        });
      }
      for (const name of discoveredToolNames(prev, next)) deferredDiscoveries.add(name);
      pairsChecked++;
    }
  }
  if (pairsChecked === 0) {
    throw Error("CLAUDE_PROVIDER_HISTORY_NO_PAIRS_CHECKED");
  }
  return {
    conversations: byConversation.size,
    mainExchanges: mainExchanges.length,
    auxiliaryExchanges,
    pairsChecked,
    deferredDiscoveries: [...deferredDiscoveries].sort(),
    toolSearchObserved: mainExchanges.some((exchange) => exchange.toolSearchPresent),
    brainReadObserved: mainExchanges.some((exchange) => exchange.brainReadSucceeded),
  };
}
