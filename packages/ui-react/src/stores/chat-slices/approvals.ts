import {
  GOOGLE_NOTE_BODY_SCHEMA,
  GOOGLE_READ_APPROVAL_SCHEMA,
  GOOGLE_TRAINING_WARNING_SCHEMA,
} from "@schlessera/brain-ui-sdk/tool-contracts";
/**
 * Approvals (#1361, #4966, #3595, #4967): tool-permission cards, the open
 * chat's network approval stack (with in-place revision updates and host-owned
 * terminal receipts), active session network grants, and restored-card closure.
 */
import type { NetworkApprovalOffer, ServerToolResolution } from "@schlessera/brain-ui-sdk/protocol";
import { POLICY_CHANGE_REVIEW_SCHEMA } from "@schlessera/brain-ui-sdk/tool-contracts";
import type {
  ChatKey,
  ChatMessage,
  ChatState,
  NetworkApprovalReceipt,
  PendingNetworkApproval,
  SessionChat,
  ToolCall,
} from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";

type ApprovalsSliceSlice = Pick<
  ChatState,
  | "networkGrants"
  | "setNetworkGrants"
  | "addGoogleReadAnswer"
  | "googleReadGrants"
  | "setGoogleReadGrants"
  | "markGoogleReadGrantsUnverified"
  | "noteGoogleGrantCallResult"
  | "markGoogleReadGrant"
  | "markNetworkApprovalSending"
  | "resetNetworkApprovalSending"
  | "applyToolResolution"
  | "requestToolApproval"
  | "applyVoicePermission"
  | "resolveToolApproval"
  | "markApprovalUnbound"
  | "closeRestoredApprovals"
  | "reopenRestoredApprovals"
  | "revokeRestoredApprovals"
>;

/**
 * How a Google read card closed without an answer from this screen (#5208):
 * a decision elsewhere, an expiry nobody answered, or an outcome the host
 * does not know.
 */
function googleClosure(
  outcome: ServerToolResolution["outcome"],
): "answered" | "expired" | "unlisted" {
  return outcome === "granted" || outcome === "denied"
    ? "answered"
    : outcome === "expired"
      ? "expired"
      : "unlisted";
}

/** Human-readable short origin label (distinguishes non-default ports & CONNECT tunnels). */
export function formatNetworkOriginLabel(
  origin: string | undefined,
  network: NetworkApprovalOffer | undefined,
  input: Record<string, unknown>,
): string {
  if (network) {
    const defaultPort =
      (network.scheme === "http" && network.port === 80) ||
      ((network.scheme === "https" || network.scheme === "connect") && network.port === 443);
    const hostPort = defaultPort ? network.host : `${network.host}:${network.port}`;
    return network.transport === "connect" && !network.managedReference
      ? `${hostPort} · tunnel`
      : hostPort;
  }
  if (typeof input.host === "string" && input.host.length > 0) {
    const port = typeof input.port === "number" ? input.port : undefined;
    return port && port !== 80 && port !== 443 ? `${input.host}:${port}` : input.host;
  }
  return origin ?? "network";
}

function receiptFromResolution(
  msg: ServerToolResolution,
  existing: Pick<PendingNetworkApproval, "origin" | "originLabel" | "turnId"> | undefined,
  nextId: () => string,
): NetworkApprovalReceipt {
  const origin = existing?.origin ?? msg.toolUseId;
  const originLabel = existing?.originLabel ?? msg.reason?.match(/for ([^\s]+)/)?.[1] ?? "network";
  let state: NetworkApprovalReceipt["state"];
  let reason = msg.reason;
  if (msg.outcome === "granted") {
    state = "granted";
  } else if (msg.outcome === "unknown") {
    state = "unknown";
    reason = "This request had already closed — nothing ran";
  } else if (msg.outcome === "denied") {
    state = "withdrawn";
    reason = msg.reason || `Denied · ${originLabel}`;
  } else if (msg.expiryCause === "operation_cancelled") {
    state = "withdrawn";
    reason = `Withdrawn · ${originLabel} stopped waiting`;
  } else {
    state = "expired";
    reason = msg.reason || `Expired · ${originLabel} · chat turn ended`;
  }
  return {
    id: nextId(),
    toolUseId: msg.toolUseId,
    ...((msg.turnId ?? existing?.turnId) ? { turnId: msg.turnId ?? existing?.turnId } : {}),
    origin,
    originLabel,
    state,
    ...(msg.networkScope
      ? { scope: msg.networkScope }
      : msg.outcome === "granted"
        ? { scope: "legacy" as const }
        : {}),
    ...(msg.grantedByGrant ? { grantedByGrant: true } : {}),
    ...(reason ? { reason } : {}),
    at: Date.now(),
  };
}

function appendReceipt(
  current: readonly NetworkApprovalReceipt[] | undefined,
  receipt: NetworkApprovalReceipt,
): NetworkApprovalReceipt[] {
  const list = [...(current ?? [])];
  const idx = list.findIndex((r) => r.toolUseId === receipt.toolUseId);
  if (idx >= 0) {
    // Idempotent upgrade: e.g., provisional expired replaced by terminal expired with cause/reason.
    list[idx] = { ...list[idx]!, ...receipt, id: list[idx]!.id };
    return list;
  }
  return [...list.slice(-99), receipt];
}

/** The answered Google read records a chat keeps: the host's own replay bound (`GOOGLE_READ_ANSWER_REPLAY_LIMIT`). */
const GOOGLE_READ_ANSWERS_KEPT = 500;
const NO_GOOGLE_READ_GRANTS = {
  grants: null,
  verified: false,
  ending: [],
  ended: [],
} as const satisfies ChatState["googleReadGrants"][string];

export function createApprovalsSlice(ctx: ChatSliceContext): ApprovalsSliceSlice {
  const { set, get, nextId, mutateBuffer, mutateToolHolder } = ctx;
  return {
    networkGrants: {},
    setNetworkGrants: (sessionId, grants) =>
      set((state) => ({
        networkGrants: { ...state.networkGrants, [sessionId]: grants },
      })),

    // Once per record id: live delivery and every resume replay carry the same
    // id (#4207). The host replays at most its newest 500 per chat; so does this.
    // A record the host later marks withheld (#5576), because its answer never
    // left, comes again under its id and takes its place; nothing unmarks one.
    addGoogleReadAnswer: (key, answer) =>
      mutateBuffer(key, (chat) => {
        const list = chat.googleReadAnswers ?? [];
        const kept = list.findIndex((item) => item.id === answer.id);
        if (kept !== -1) {
          if (!answer.withheld || list[kept]!.withheld) return {};
          return { googleReadAnswers: list.map((item, i) => (i === kept ? answer : item)) };
        }
        const next = [...list, answer]
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(-GOOGLE_READ_ANSWERS_KEPT);
        // A replayed record older than every kept one changes nothing, so a new array means a new record.
        return next.includes(answer) ? { googleReadAnswers: next } : {};
      }),
    googleReadGrants: {},
    setGoogleReadGrants: (sessionId, grants) =>
      set((state) => {
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        // An ended grant is never listed live again, even by a list that was on its way before the end.
        const ended = new Set(current.ended.map((row) => row.id));
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: {
              ...current,
              verified: true,
              grants: grants.filter((g) => !ended.has(g.id)),
            },
          },
        };
      }),
    // A subagent's step is not a flat tool call, so its result changes no
    // message: it is kept here, once, only when it settles the call that
    // caused a card answered "Allow for this session" (#5288's source id).
    // No cap: an id is kept only for such a card's cause, so the chat's own
    // answered cards bound the list (one id per card at most), and evicting
    // one would make a later cause look already seen.
    noteGoogleGrantCallResult: (key, toolUseId) =>
      mutateBuffer(key, (chat) => {
        if (chat.googleGrantCallsSettled?.includes(toolUseId)) return {};
        const calls = chat.messages.flatMap((m) => m.toolCalls);
        if (calls.some((t) => t.id === toolUseId)) return {};
        if (
          !calls.some(
            (t) =>
              t.approvalKind === "google" &&
              t.googleAnswer?.forSession &&
              (t.approvalSourceToolUseId ?? t.id) === toolUseId,
          )
        )
          return {};
        return { googleGrantCallsSettled: [...(chat.googleGrantCallsSettled ?? []), toolUseId] };
      }),
    markGoogleReadGrantsUnverified: (sessionId) =>
      set((state) => {
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        if (!current.verified) return state;
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: { ...current, verified: false },
          },
        };
      }),
    markGoogleReadGrant: (sessionId, grantId, mark) =>
      set((state) => {
        const current = state.googleReadGrants[sessionId] ?? NO_GOOGLE_READ_GRANTS;
        const ending = current.ending.filter((id) => id !== grantId);
        if (mark === "ending") ending.push(grantId);
        let { grants, ended } = current;
        if (mark === "ended") {
          // A grant ended from a line before any list answered has no row: only its lines say so.
          const row = grants?.find((g) => g.id === grantId);
          if (!ended.some((r) => r.id === grantId))
            ended = [
              ...ended,
              row ?? {
                id: grantId,
                operation: null,
                grantedAt: 0,
                expiresAt: 0,
                answeredCount: 0,
                limit: 0,
              },
            ];
          grants = grants ? grants.filter((g) => g.id !== grantId) : grants;
        }
        return {
          googleReadGrants: {
            ...state.googleReadGrants,
            [sessionId]: { ...current, grants, ending, ended },
          },
        };
      }),

    markNetworkApprovalSending: (key, toolUseId, scope) =>
      mutateBuffer(key, (chat) => {
        const list = chat.networkApprovals;
        if (!list?.some((item) => item.toolUseId === toolUseId)) return {};
        return {
          networkApprovals: list.map((item) =>
            item.toolUseId === toolUseId
              ? { ...item, sending: true, ...(scope ? { sendingScope: scope } : {}) }
              : item,
          ),
        };
      }),

    resetNetworkApprovalSending: (key, toolUseId) =>
      mutateBuffer(key, (chat) => {
        const list = chat.networkApprovals;
        if (!list?.some((item) => item.toolUseId === toolUseId && item.sending)) return {};
        return {
          networkApprovals: list.map((item) => {
            if (item.toolUseId !== toolUseId) return item;
            const { sending: _s, sendingScope: _sc, ...rest } = item;
            return rest;
          }),
        };
      }),

    applyToolResolution: (msg) => {
      const state = get();
      const candidateKeys: ChatKey[] =
        msg.sessionId !== undefined
          ? [msg.sessionId]
          : [
              ...(state.activeSessionId ? [state.activeSessionId] : []),
              ...Object.keys(state.buffers).filter((k) => k !== state.activeSessionId),
              null,
            ];
      let matchedKey: ChatKey | undefined;
      let matchedItem: PendingNetworkApproval | undefined;
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        const found = buf?.networkApprovals?.find((item) => item.toolUseId === msg.toolUseId);
        if (found) {
          matchedKey = k;
          matchedItem = found;
          break;
        }
      }
      if (matchedKey !== undefined && matchedItem) {
        const receipt = receiptFromResolution(msg, matchedItem, nextId);
        mutateBuffer(matchedKey, (chat) => ({
          networkApprovals: (chat.networkApprovals ?? []).filter(
            (item) => item.toolUseId !== msg.toolUseId,
          ),
          networkReceipts: appendReceipt(chat.networkReceipts, receipt),
        }));
        return;
      }
      // Idempotent upgrade of an already-recorded receipt (including draft buffers), preserving origin/originLabel (#4966 RC4).
      let existingReceiptKey: ChatKey | undefined;
      let existingReceipt: NetworkApprovalReceipt | undefined;
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        const found = buf?.networkReceipts?.find((r) => r.toolUseId === msg.toolUseId);
        if (found) {
          existingReceiptKey = k;
          existingReceipt = found;
          break;
        }
      }
      if (existingReceiptKey !== undefined && existingReceipt) {
        const receipt = receiptFromResolution(msg, existingReceipt, nextId);
        mutateBuffer(existingReceiptKey, (chat) => ({
          networkReceipts: appendReceipt(chat.networkReceipts, receipt),
        }));
        return;
      }
      // Standalone standing-grant receipt (no prior card or receipt).
      if (msg.grantedByGrant) {
        const targetKey: ChatKey | undefined =
          msg.sessionId !== undefined
            ? msg.sessionId
            : (state.activeSessionId ?? (state.draft ? null : undefined));
        if (targetKey !== undefined) {
          const receipt = receiptFromResolution(msg, undefined, nextId);
          mutateBuffer(targetKey, (chat) => ({
            networkReceipts: appendReceipt(chat.networkReceipts, receipt),
          }));
          return;
        }
      }
      // Also settle ordinary tool cards if the host resolved them (e.g. expired/unknown) without a tool_result.
      // A Google read card answered here is reconciled too (#5208): an answer the host never took is not claimed.
      for (const k of candidateKeys) {
        const buf = k === null ? state.draft : state.buffers[k];
        if (
          !buf?.messages.some((m) =>
            m.toolCalls.some(
              (t) =>
                t.id === msg.toolUseId &&
                (t.status === "pending_approval" ||
                  t.approvalSending ||
                  (t.approvalKind === "google" && t.googleAnswer)),
            ),
          )
        ) {
          continue;
        }
        mutateToolHolder(k, msg.toolUseId, (holder) => ({
          ...holder,
          toolCalls: holder.toolCalls.map((t) => {
            if (t.id !== msg.toolUseId) return t;
            if (t.approvalKind === "google" && t.googleAnswer) {
              // A card choice reaches the host as an allow, so granted and denied both mean it was answered.
              if (msg.outcome === "granted" || msg.outcome === "denied") return t;
              const { googleAnswer: _dropped, ...rest } = t;
              return {
                ...rest,
                status: "denied" as const,
                googleClosed: googleClosure(msg.outcome),
              };
            }
            // A Google read card or one of Brain's own cards, the training warning (#5127) or the note card (#5126), live or
            // restored, closes in its own words; a recovery closure that already says more is kept.
            if (
              t.approvalKind === "google" &&
              (GOOGLE_READ_APPROVAL_SCHEMA.safeParse(t.input).success ||
                GOOGLE_TRAINING_WARNING_SCHEMA.safeParse(t.input).success ||
                GOOGLE_NOTE_BODY_SCHEMA.safeParse(t.input).success)
            ) {
              if (t.readOnly && t.readOnly !== "unlisted") return t;
              return {
                ...t,
                status: msg.outcome === "granted" ? ("approved" as const) : ("denied" as const),
                approvalSending: false,
                googleClosed: googleClosure(msg.outcome),
              };
            }
            // A restored card not answered from this page keeps its D52 §4 R3
            // closure semantics (`answered on another device` / `ended with the turn`).
            if (t.restored && !t.approvalSending) {
              if (t.readOnly && t.readOnly !== "unlisted") return t;
              const closure =
                msg.outcome === "granted" || msg.outcome === "denied"
                  ? ("answered" as const)
                  : ("ended" as const);
              return { ...t, readOnly: closure };
            }
            const nextStatus =
              msg.outcome === "granted" ? ("approved" as const) : ("denied" as const);
            return {
              ...t,
              status: nextStatus,
              approvalSending: false,
              ...(msg.outcome === "granted" ? { startedAt: Date.now() } : {}),
            };
          }),
        }));
        break;
      }
    },

    requestToolApproval: (
      key,
      toolUseId,
      toolName,
      input,
      description,
      kind,
      rememberable,
      turnId,
      display,
      meta,
    ) =>
      mutateBuffer(key, (chat) => {
        // Network taint approval cards live in the open chat's pinned stack (#4967),
        // never creating synthetic `Network` rows in the transcript.
        const isNetworkStackCard = toolName === "Network" && Boolean(meta?.network || meta?.origin);
        if (isNetworkStackCard) {
          const now = Date.now();
          const list = [...(chat.networkApprovals ?? [])];
          const idx = list.findIndex((item) => item.toolUseId === toolUseId);
          const origin =
            meta?.origin ?? (typeof input.target === "string" ? input.target : toolUseId);
          const originLabel = formatNetworkOriginLabel(origin, meta?.network, input);
          if (idx >= 0) {
            const prev = list[idx]!;
            if (prev.readOnly && prev.readOnly !== "unlisted") return {};
            const revisionChanged = meta?.revision !== undefined && meta.revision !== prev.revision;
            const { sending: _s, sendingScope: _sc, readOnly: _ro, ...basePrev } = prev;
            list[idx] = {
              ...basePrev,
              input,
              origin,
              originLabel,
              ...(description !== undefined ? { description } : {}),
              ...(turnId !== undefined ? { turnId } : {}),
              ...(meta?.revision !== undefined ? { revision: meta.revision } : {}),
              ...(meta?.network !== undefined ? { network: meta.network } : {}),
              updatedAt: revisionChanged ? now : prev.updatedAt,
              revisionCount: revisionChanged ? prev.revisionCount + 1 : prev.revisionCount,
            };
            return { networkApprovals: list };
          }
          const restored = !chat.isStreaming ? (true as const) : undefined;
          list.push({
            toolUseId,
            toolName,
            input,
            ...(description !== undefined ? { description } : {}),
            ...(turnId !== undefined ? { turnId } : {}),
            origin,
            originLabel,
            ...(meta?.revision !== undefined ? { revision: meta.revision } : {}),
            ...(meta?.network !== undefined ? { network: meta.network } : {}),
            createdAt: now,
            updatedAt: now,
            revisionCount: 1,
            ...(restored ? { restored } : {}),
          });
          return { networkApprovals: list };
        }

        const msgs = [...chat.messages];
        const request = (previous: ToolCall | undefined, restored: boolean): ToolCall => ({
          id: toolUseId,
          name: toolName,
          input,
          inputJson: JSON.stringify(input, null, 2),
          status: "pending_approval",
          ...(kind ? { approvalKind: kind } : {}),
          ...(kind === "policy" && POLICY_CHANGE_REVIEW_SCHEMA.safeParse(input.policyReview).success
            ? { policyChange: POLICY_CHANGE_REVIEW_SCHEMA.parse(input.policyReview) }
            : {}),
          ...(rememberable === false ? { approvalRememberable: false } : {}),
          ...(description ? { approvalDescription: description } : {}),
          ...(display ? { approvalDisplay: display } : {}),
          ...(meta?.sourceToolUseId ? { approvalSourceToolUseId: meta.sourceToolUseId } : {}),
          ...(meta?.revision ? { approvalRevision: meta.revision } : {}),
          ...(meta?.origin ? { approvalOrigin: meta.origin } : {}),
          ...(meta?.network ? { approvalNetwork: meta.network } : {}),
          ...((previous?.status === "pending_approval" ? previous.restored : restored)
            ? { restored: true as const, ...(turnId ? { approvalTurnId: turnId } : {}) }
            : {}),
        });
        const holder = msgs.findLastIndex(
          (m) => m.role === "assistant" && m.toolCalls.some((t) => t.id === toolUseId),
        );
        if (holder !== -1) {
          const target = msgs[holder]!;
          msgs[holder] = {
            ...target,
            toolCalls: target.toolCalls.map((t) =>
              t.id !== toolUseId || (t.readOnly && t.readOnly !== "unlisted")
                ? t
                : request(t, !target.isStreaming),
            ),
          };
          return { messages: msgs };
        }
        let index = turnId
          ? msgs.findLastIndex((m) => m.role === "assistant" && m.turnId === turnId)
          : -1;
        if (index === -1) {
          const last = msgs.findLastIndex((m) => m.role === "assistant");
          const lastUser = msgs.findLastIndex((m) => m.role === "user");
          const candidate = last === -1 ? undefined : msgs[last]!;
          if (
            candidate &&
            (candidate.isStreaming || last > lastUser) &&
            (!candidate.turnId || !turnId || candidate.turnId === turnId)
          ) {
            index = last;
          }
        }
        if (index === -1) {
          msgs.push({
            id: nextId(),
            role: "assistant",
            content: "",
            toolCalls: [request(undefined, true)],
            parts: [{ kind: "tool", toolIndex: 0 }],
            isStreaming: false,
            timestamp: Date.now(),
            turnShell: true,
            ...(turnId ? { turnId } : {}),
          });
          return { messages: msgs };
        }
        const last = msgs[index]!;
        const existingIdx = last.toolCalls.findIndex(
          (t) => t.name === toolName && t.status === "streaming",
        );
        const tools = [...last.toolCalls];
        const toolCall = request(undefined, !last.isStreaming);
        let parts = last.parts;
        if (existingIdx >= 0) {
          tools[existingIdx] = toolCall;
        } else {
          parts = [...parts, { kind: "tool", toolIndex: tools.length }];
          tools.push(toolCall);
        }
        msgs[index] = { ...last, toolCalls: tools, parts };
        return { messages: msgs };
      }),

    applyVoicePermission: (receipt) => {
      const key = receipt.sessionId;
      const chat = get().buffers[key];
      const owns = (m: ChatMessage, t: ToolCall) =>
        t.id === receipt.toolUseId &&
        (t.approvalTurnId ?? m.turnId ?? m.streamTurnId) === receipt.turnId;
      if (
        !chat?.messages.some((m) =>
          m.toolCalls.some((t) => owns(m, t) && t.voicePermission !== receipt),
        )
      )
        return;
      mutateBuffer(key, (current) => ({
        messages: current.messages.map((m) =>
          !m.toolCalls.some((t) => owns(m, t) && t.voicePermission !== receipt)
            ? m
            : {
                ...m,
                toolCalls: m.toolCalls.map((t) => {
                  if (!owns(m, t) || t.voicePermission === receipt) return t;
                  return { ...t, voicePermission: receipt };
                }),
              },
        ),
      }));
    },

    markApprovalUnbound: (key, toolUseId) =>
      mutateToolHolder(key, toolUseId, (holder) => ({
        ...holder,
        toolCalls: holder.toolCalls.map((t) =>
          t.id === toolUseId && t.status === "pending_approval" && !t.approvalUnbound
            ? { ...t, approvalUnbound: true as const }
            : t,
        ),
      })),

    resolveToolApproval: (key, toolUseId, approved, googleAnswer) =>
      mutateToolHolder(key, toolUseId, (last) => ({
        ...last,
        toolCalls: last.toolCalls.map((t) =>
          t.id === toolUseId
            ? {
                ...t,
                status: approved ? ("approved" as const) : ("denied" as const),
                ...(approved ? { startedAt: Date.now() } : {}),
                ...(googleAnswer ? { googleAnswer } : {}),
              }
            : t,
        ),
      })),

    closeRestoredApprovals: (key, closures) => {
      if (closures.length === 0) return;
      const byId = new Map(closures.map((c) => [c.toolUseId, c.closure]));
      mutateBuffer(key, (chat) => {
        let changed = false;
        const messages = chat.messages.map((m) => {
          if (m.role !== "assistant" || !m.toolCalls.some((t) => byId.has(t.id))) return m;
          let touched = false;
          const toolCalls = m.toolCalls.map((t) => {
            const closure = byId.get(t.id);
            if (!closure || !t.restored || t.readOnly === closure) return t;
            if (t.status === "approved" || t.status === "denied") return t;
            if (t.readOnly && t.readOnly !== "unlisted") return t;
            touched = true;
            return { ...t, readOnly: closure };
          });
          if (!touched) return m;
          changed = true;
          return { ...m, toolCalls };
        });
        let netChanged = false;
        const networkApprovals = chat.networkApprovals?.map((item) => {
          const closure = byId.get(item.toolUseId);
          if (!closure || !item.restored || item.readOnly === closure) return item;
          if (item.readOnly && item.readOnly !== "unlisted") return item;
          netChanged = true;
          return { ...item, readOnly: closure };
        });
        return changed || netChanged
          ? {
              ...(changed ? { messages } : {}),
              ...(netChanged && networkApprovals ? { networkApprovals } : {}),
            }
          : {};
      });
    },

    reopenRestoredApprovals: (key, toolUseIds) => {
      const reopen = (t: ToolCall) =>
        toolUseIds.includes(t.id) && t.readOnly === "unlisted" && t.status === "pending_approval";
      const reopenNet = (item: PendingNetworkApproval) =>
        toolUseIds.includes(item.toolUseId) && item.readOnly === "unlisted";
      const chat = key === null ? get().draft : get().buffers[key];
      const hasTool = chat?.messages.some((m) => m.toolCalls.some(reopen));
      const hasNet = chat?.networkApprovals?.some(reopenNet);
      if (!hasTool && !hasNet) return;
      mutateBuffer(key, (current) => ({
        ...(hasTool
          ? {
              messages: current.messages.map((m) => {
                if (!m.toolCalls.some(reopen)) return m;
                return {
                  ...m,
                  toolCalls: m.toolCalls.map((t) => {
                    if (!reopen(t)) return t;
                    const { readOnly: _closed, ...open } = t;
                    return open;
                  }),
                };
              }),
            }
          : {}),
        ...(hasNet && current.networkApprovals
          ? {
              networkApprovals: current.networkApprovals.map((item) => {
                if (!reopenNet(item)) return item;
                const { readOnly: _closed, ...open } = item;
                return open;
              }),
            }
          : {}),
      }));
    },

    revokeRestoredApprovals: () =>
      set((state) => {
        const revoke = (chat: SessionChat): SessionChat => {
          const hasTool = chat.messages.some((m) =>
            m.toolCalls.some((t) => t.restored && t.readOnly !== "revoked"),
          );
          const hasNet = chat.networkApprovals?.some(
            (item) => item.restored && item.readOnly !== "revoked",
          );
          if (!hasTool && !hasNet) return chat;
          const messages = hasTool
            ? chat.messages.map((m) => {
                if (!m.toolCalls.some((t) => t.restored && t.readOnly !== "revoked")) return m;
                const toolCalls = m.toolCalls.map((t) => {
                  if (!t.restored || t.readOnly === "revoked") return t;
                  const { approvalTurnId: _turn, ...rest } = t;
                  return { ...rest, id: `revoked-${nextId()}`, readOnly: "revoked" as const };
                });
                if (!m.turnShell) return { ...m, toolCalls };
                const { turnId: _shellTurn, ...shell } = m;
                return { ...shell, toolCalls };
              })
            : chat.messages;
          const networkApprovals =
            hasNet && chat.networkApprovals
              ? chat.networkApprovals.map((item) => {
                  if (!item.restored || item.readOnly === "revoked") return item;
                  const { turnId: _t, ...rest } = item;
                  return {
                    ...rest,
                    toolUseId: `revoked-${nextId()}`,
                    readOnly: "revoked" as const,
                  };
                })
              : chat.networkApprovals;
          return { ...chat, messages, ...(networkApprovals ? { networkApprovals } : {}) };
        };
        const buffers = Object.fromEntries(
          Object.entries(state.buffers).map(([id, chat]) => [id, revoke(chat)]),
        );
        const changed = Object.keys(buffers).some((id) => buffers[id] !== state.buffers[id]);
        const draft = state.draft ? revoke(state.draft) : state.draft;
        if (!changed && draft === state.draft) return state;
        return { buffers, draft };
      }),
  };
}
