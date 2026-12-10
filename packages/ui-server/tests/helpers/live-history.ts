/**
 * A voice start's history read and projected for Google in one step, as the
 * conversation host does it in two: it reads the source early and projects at
 * its own last boundary before the provider opens (#5547 review F5).
 */
import type { ConversationHistoryEnvelope } from "@schlessera/brain-ui-sdk/server";
import type { WsHost } from "../../src/ws/host.js";
import {
  projectLiveHistoryFor,
  readLiveHistorySource,
  type LiveHistoryGoogle,
} from "../../src/ws/live-history.js";

export async function readLiveHistory(
  host: WsHost,
  principalId: string,
  target: Parameters<typeof readLiveHistorySource>[2],
  authorized: () => boolean,
  google?: LiveHistoryGoogle,
): Promise<ConversationHistoryEnvelope | undefined> {
  const source = await readLiveHistorySource(host, principalId, target, authorized);
  return source && projectLiveHistoryFor(source, google);
}
