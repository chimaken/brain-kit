import { z } from "zod";
import type { GoogleError } from "../catalog.js";
import { outputs, type McpSearchPage } from "./codecs.js";
import { accountCall, Limit } from "./concurrency.js";
import {
  AdmissionRefusal,
  createRequester,
  denied,
  Failure,
  incompatible,
  cancelled,
  untilAbort,
  isTargetIndependentFailure,
  type McpConnection,
} from "./request.js";
import {
  inputFor,
  isMcpWriteTool,
  operations,
  readCatalog,
  type Catalog,
  type McpInput,
  type McpReadOperation,
  type McpReadTool,
  type McpValue,
  type McpWriteInput,
  type McpWriteTool,
  type McpWriteValue,
} from "./tools.js";

/**
 * One of Google's approval requests: the locally described call, the server's machine
 * choices in form order, and the dialog Google asks the host to render. A search's own
 * thread reads carry `operation: "gmail.search"` with `tool: "get_thread"`, because they
 * belong to that search. The dialog text can quote mail, so it is untrusted: a host shows
 * it to the owner inert and never to a model.
 */
export interface McpApproval {
  operation: McpReadOperation;
  tool: McpReadTool;
  arguments: Readonly<Record<string, unknown>>;
  choices: readonly string[];
  /** Google's Markdown message, when it sent one. */
  message?: string;
  /** Google's question, the choice's title, when it sent one. */
  question?: string;
  /** Google's label for each choice, parallel to `choices`, when it sent them. */
  labels?: readonly string[];
}
export interface GoogleMcpOptions extends McpConnection {
  account: string;
  /** Return an offered value to send it, or null to end the call locally. */
  approve?: (request: McpApproval, signal: AbortSignal) => string | null | Promise<string | null>;
}
type McpOmission = Pick<GoogleError, "code" | "reason">;
export type McpResult<T> =
  | {
      ok: true;
      value: T;
      /** Owner-only search diagnostics, bounded by the page size; never part of a model-facing value. */
      omitted?: McpOmission[];
    }
  | { ok: false; error: GoogleError };
/**
 * Google's confirmation of one write (#4211 scope 6): the tool, the
 * arguments of the request Google asks about as this client sent them (#4217:
 * a caller may allow exactly its own request), and the machine choices Google
 * offered. Google's dialog text (its message, question and choice labels) is
 * dropped here: nothing shows it, and no model sees it.
 */
export interface McpWriteConfirmation {
  tool: McpWriteTool;
  arguments: Readonly<Record<string, unknown>>;
  choices: readonly string[];
}
/**
 * A confirmation the client declined itself, never asking the caller:
 * unreadable (no `approval_choice` form, or a tool error), or asked again
 * after Allow once went. Metadata only: an unreadable request's choices are
 * not trusted, so none are kept.
 */
export interface McpUnansweredConfirmation extends Pick<McpWriteConfirmation, "tool" | "choices"> {
  reason: "confirmation_unreadable" | "confirmation_repeated";
}
/** The caller's decision on one read (#5563), as a write's {@link McpWriteHooks.admit}. */
export interface McpReadHooks {
  /**
   * The read's admission: called synchronously immediately before each
   * request that may complete it (the read, its retry, and an approval answer
   * other than `DENY_ONCE`), after every transport wait: catalog discovery,
   * the account's semaphore and the token. An error ends the read, and that
   * request is not sent. A denial goes unchecked: it carries nothing and
   * stops Google.
   */
  admit(): GoogleError | null;
}
/** The caller's two decisions on one write. */
export interface McpWriteHooks {
  /**
   * The write's final admission: called synchronously immediately before the
   * request that may execute it, after every transport wait, with the
   * credential that request's token was issued under (null when the
   * connection named none, #5563). An error ends the call, and nothing is sent.
   */
  admit(credential: string | null): GoogleError | null;
  /**
   * Google asked to confirm the write. Null answers `ALLOW_ONCE`; an error
   * declines, and Google is sent nothing more, so the write did not run.
   */
  confirm(request: McpWriteConfirmation): GoogleError | null;
  /**
   * The allowed answer's last check: called synchronously immediately before
   * it is sent, after every wait. An error withholds it, and the write did not run.
   */
  answer(): GoogleError | null;
  /** A confirmation this client declined without asking. Recording it never changes the call's answer. */
  unanswered(request: McpUnansweredConfirmation): void;
  /**
   * The allowed answer never left: its request failed before it was sent
   * (the call was cancelled, or the credential failed while it waited for
   * its token), before `answer` ran. Google executes nothing until it is
   * answered, so the write did not run. Recording it never changes the call's answer.
   */
  unsent(failure: GoogleError): void;
}
/** A write's answer. `dispatched` is false only when Google cannot have executed it. */
type McpWriteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: GoogleError; dispatched: boolean };
export interface GoogleMcpClient {
  /** Discover the catalog now. The first execute also discovers it if needed. */
  start(signal?: AbortSignal): Promise<McpResult<void>>;
  /**
   * Search omits target-dependent read failures while labels are hidden; this local policy is never sent to Google.
   * `hooks.admit` refusing answers its own error, and that request was never sent.
   */
  execute<O extends McpReadOperation>(
    operation: O,
    input: McpInput<O>,
    signal?: AbortSignal,
    hiddenLabels?: readonly string[],
    hooks?: McpReadHooks,
  ): Promise<McpResult<McpValue<O>>>;
  /** One write tool call, never retried, under the account's write limit. */
  write<T extends McpWriteTool>(
    tool: T,
    input: McpWriteInput<T>,
    signal: AbortSignal,
    hooks: McpWriteHooks,
  ): Promise<McpWriteResult<McpWriteValue<T>>>;
}

const approvalForm = z.object({
  requestState: z.string().min(1),
  inputRequests: z.strictObject({
    approval_choice: z.object({
      method: z.literal("elicitation/create"),
      params: z.object({
        mode: z.literal("form"),
        message: z.string().optional(),
        requestedSchema: z.object({
          type: z.literal("object"),
          required: z.tuple([z.literal("approval_choice")]),
          properties: z.strictObject({
            approval_choice: z
              .object({
                type: z.literal("string"),
                enum: z.array(z.string().min(1)).min(1),
                title: z.string().optional(),
                enumNames: z.array(z.string()).optional(),
              })
              .refine(
                (choice) =>
                  choice.enumNames === undefined || choice.enumNames.length === choice.enum.length,
              ),
          }),
        }),
      }),
    }),
  }),
});
const complete = z.object({
  resultType: z.literal("complete").optional(),
  isError: z.literal(false).optional(),
  structuredContent: z.record(z.string(), z.unknown()),
  inputRequests: z.never().optional(),
});
const listPage = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().min(1).optional(),
});

async function result<T>(work: () => Promise<T>): Promise<McpResult<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    // The caller's own admission refusal answers as itself: the request it stopped never left.
    return {
      ok: false,
      error: (error instanceof Failure || error instanceof AdmissionRefusal
        ? error
        : incompatible("unexpected_shape")
      ).detail,
    };
  }
}

/**
 * Whether a search hit lists exactly its whole thread, each message once and with its label
 * ids, so that the hit alone establishes the thread's labels and its aggregates. A hit without
 * a count, or one listing more or fewer messages than it reports, is read instead.
 */
function listsWholeThread(hit: McpSearchPage["threads"][number]): boolean {
  const messages = hit.messages ?? [];
  const total = hit.messageCount;
  return (
    total !== undefined &&
    total >= 1 &&
    messages.length === total &&
    new Set(messages.map((message) => message.id)).size === total &&
    messages.every((message) => message.labelIds !== undefined)
  );
}

/** Plan §8: the catalog stays in memory and is refreshed well within its 30-day bound. */
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** One stateless client and one memory-only catalog for this credential and server. */
export function createGoogleMcpClient(options: GoogleMcpOptions): GoogleMcpClient {
  const request = createRequester(options);
  const initializing = new Limit(1);
  let catalog: Catalog | undefined;
  let discoveredAt = 0;
  const current = () =>
    catalog && Date.now() - discoveredAt < CATALOG_MAX_AGE_MS ? catalog : undefined;
  async function discover(signal: AbortSignal) {
    const known = current();
    if (known) return known;
    return initializing.run(signal, async () => {
      const known = current();
      if (known) return known;
      const entries: unknown[] = [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const response = await request(
          { method: "tools/list", params: cursor ? { cursor } : {} },
          "read",
          signal,
        );
        const page = listPage.safeParse(response);
        if (!page.success) throw incompatible("catalog_shape");
        for (const entry of page.data.tools) entries.push(entry);
        cursor = page.data.nextCursor;
        if (cursor && (cursors.has(cursor) || cursors.size >= 32))
          throw incompatible("catalog_pagination");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      catalog = readCatalog(options.server, entries);
      discoveredAt = Date.now();
      return catalog;
    });
  }

  async function call<T extends McpReadTool>(
    operation: McpReadOperation,
    tool: T,
    args: Record<string, unknown>,
    signal: AbortSignal,
    hooks?: McpReadHooks,
  ): Promise<z.output<(typeof outputs)[T]>> {
    const headers = (await discover(signal)).get(tool);
    if (!headers) throw incompatible("catalog_mismatch");
    const params = { name: tool, arguments: args };
    // Checked again immediately before each request that may complete the read, after discovery, the semaphore and its token (#5563).
    const admit = hooks ? { admit: () => hooks.admit() } : {};
    let reply = await request({ method: "tools/call", params, headers, ...admit }, "read", signal);
    const prompted = reply.resultType === "input_required";
    if (prompted) {
      const form = approvalForm.safeParse(reply);
      if (!form.success || !options.approve || reply.isError === true) throw denied();
      const { message, requestedSchema } = form.data.inputRequests.approval_choice.params;
      const { enum: choices, title, enumNames } = requestedSchema.properties.approval_choice;
      let answer: string | null;
      try {
        answer = await untilAbort(
          Promise.resolve(
            options.approve(
              {
                operation,
                tool,
                arguments: { ...args },
                choices: [...choices],
                ...(message === undefined ? {} : { message }),
                ...(title === undefined ? {} : { question: title }),
                ...(enumNames === undefined ? {} : { labels: [...enumNames] }),
              },
              signal,
            ),
          ),
          signal,
        );
      } catch {
        if (signal.aborted) throw cancelled();
        throw denied();
      }
      if (!answer || !choices.includes(answer)) throw denied();
      reply = await request(
        {
          method: "tools/call",
          headers,
          ...(answer === "DENY_ONCE" ? {} : admit),
          params: {
            ...params,
            requestState: form.data.requestState,
            inputResponses: {
              approval_choice: { action: "accept", content: { approval_choice: answer } },
            },
          },
        },
        "read",
        signal,
        true,
      );
      if (answer === "DENY_ONCE") throw denied();
    }
    const envelope = complete.safeParse(reply);
    const data = envelope.success && outputs[tool].safeParse(envelope.data.structuredContent);
    if (!data || !data.success) {
      if (prompted) throw denied();
      if (reply.isError === true) throw new Failure("upstream_error", "tool_error");
      throw incompatible("unexpected_shape");
    }
    const idField = {
      get_thread: "threadId",
      get_message: "messageId",
      get_draft: "draftId",
    } as const;
    if ("id" in data.data && data.data.id !== args[idField[tool as keyof typeof idField]]) {
      throw prompted ? denied() : incompatible("result_id");
    }
    return data.data as z.output<(typeof outputs)[T]>;
  }

  /**
   * One write. Its final admission runs immediately before the request; a
   * confirmation Google asks for is answered `ALLOW_ONCE` only when the caller
   * allows it, once more immediately before that answer goes. Anything a sent
   * write answers that this does not read may have happened: `outcome_unknown`.
   */
  async function writeCall<T extends McpWriteTool>(
    tool: T,
    args: Record<string, unknown>,
    signal: AbortSignal,
    hooks: McpWriteHooks,
    state: { dispatched: boolean },
  ) {
    const headers = (await discover(signal)).get(tool);
    if (!headers) throw incompatible("catalog_mismatch");
    const params = { name: tool, arguments: args };
    let reply = await request(
      {
        method: "tools/call",
        params,
        headers,
        admit: (credential) => {
          const refusal = hooks.admit(credential);
          state.dispatched = refusal === null;
          return refusal;
        },
      },
      "write",
      signal,
    );
    /** The caller's record of a confirmation this client declines itself; it never changes the answer. */
    const unanswered = (request: McpUnansweredConfirmation) => {
      try {
        hooks.unanswered(request);
      } catch {
        /* Metadata only. */
      }
    };
    const offered = (form: z.infer<typeof approvalForm>) => [
      ...form.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.enum,
    ];
    if (reply.resultType === "input_required") {
      // Google executes nothing until it is answered (plan §8): nothing is dispatched again until an answer leaves.
      state.dispatched = false;
      const form = approvalForm.safeParse(reply);
      const unreadable = new Failure("approval_denied", "confirmation_unreadable").detail;
      if (!form.success || reply.isError === true) {
        unanswered({ tool, choices: [], reason: "confirmation_unreadable" });
        throw new AdmissionRefusal(unreadable);
      }
      const choices = offered(form.data);
      // A copy: the answer resends these arguments, which nothing the caller does may change.
      const refusal = hooks.confirm({ tool, arguments: structuredClone(args), choices });
      if (refusal || !choices.includes("ALLOW_ONCE"))
        throw new AdmissionRefusal(refusal ?? unreadable);
      let reached = false;
      try {
        reply = await request(
          {
            method: "tools/call",
            headers,
            admit: () => {
              reached = true;
              const late = hooks.answer();
              state.dispatched = late === null;
              return late;
            },
            params: {
              ...params,
              requestState: form.data.requestState,
              inputResponses: {
                approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
              },
            },
          },
          "write",
          signal,
          true,
        );
      } catch (error) {
        // Failed before its last check, so before it was sent (cancelled, or the credential failed): the write did not run.
        if (!reached) {
          const failure =
            error instanceof Failure ? error.detail : incompatible("unexpected_shape").detail;
          try {
            hooks.unsent(failure);
          } catch {
            /* Metadata only. */
          }
        }
        throw error;
      }
      // A second request after an allowed answer: the write may have run. It is never answered.
      if (reply.resultType === "input_required") {
        const again = approvalForm.safeParse(reply);
        unanswered({
          tool,
          choices: again.success && reply.isError !== true ? offered(again.data) : [],
          reason: "confirmation_repeated",
        });
        throw new Failure("outcome_unknown", "confirmation_repeated");
      }
    }
    const envelope = complete.safeParse(reply);
    if (!envelope.success)
      throw new Failure(
        reply.isError === true ? "upstream_error" : "outcome_unknown",
        reply.isError === true ? "tool_error" : "unexpected_shape",
      );
    const data = outputs[tool].safeParse(envelope.data.structuredContent);
    if (!data.success) throw new Failure("outcome_unknown", "unexpected_shape");
    return data.data as McpWriteValue<T>;
  }

  async function search(
    args: Record<string, unknown>,
    signal: AbortSignal,
    hiddenLabels: readonly string[],
    omitted: McpOmission[],
    hooks?: McpReadHooks,
  ): Promise<McpSearchPage> {
    // The search view lists at most five messages per thread, so a hit establishes its
    // thread's labels only when it lists the whole thread. Every other hit is read before it
    // is exposed, retaining only the fields from that read. The read belongs to this search,
    // so its approval request names the search's operation (#4553).
    if (!(await discover(signal)).has("get_thread")) throw incompatible("catalog_mismatch");
    const page = await call("gmail.search", "search_threads", args, signal, hooks);
    if (page.threads.length > Number(args.pageSize)) throw incompatible("search_page_size");
    const threads: McpSearchPage["threads"] = [];
    for (const hit of page.threads) {
      if (listsWholeThread(hit)) {
        threads.push(hit);
        continue;
      }
      try {
        const parsed = inputFor("get_thread").safeParse({
          threadId: hit.id,
          messageFormat: "MINIMAL",
        });
        if (!parsed.success) throw incompatible("thread_id");
        threads.push(await call("gmail.search", "get_thread", parsed.data, signal, hooks));
      } catch (error) {
        // Cancellation ends the search even when its last hit could not be read.
        if (hiddenLabels.length > 0 && signal.aborted) throw cancelled();
        // With hidden labels, a target-dependent failure leaves only this hit's visibility
        // unknown. Omit it; account, endpoint and local-call failures still fail the page.
        // With nothing hidden, keep the existing omission of denied/tool-error hits only.
        const unreadable =
          error instanceof Failure &&
          (error.detail.code === "approval_denied" ||
            (error.detail.code === "upstream_error" && error.detail.reason === "tool_error") ||
            (hiddenLabels.length > 0 && !isTargetIndependentFailure(error.detail)));
        if (!unreadable) throw error;
        if (hiddenLabels.length > 0)
          omitted.push({ code: error.detail.code, reason: error.detail.reason });
      }
    }
    if (threads.length === page.threads.length) return { ...page, threads };
    // A denied hit cannot contribute its count or other search metadata.
    return { threads, ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}) };
  }

  return {
    start(signal = new AbortController().signal) {
      return result(() =>
        accountCall(options.account, "read", signal, async () => {
          await discover(signal);
        }),
      );
    },
    async execute<O extends McpReadOperation>(
      operation: O,
      input: McpInput<O>,
      signal = new AbortController().signal,
      hiddenLabels: readonly string[] = [],
      hooks?: McpReadHooks,
    ) {
      const omitted: McpOmission[] = [];
      const outcome = await result(() =>
        accountCall(options.account, "read", signal, async () => {
          if (
            options.server !== "gmail" ||
            typeof operation !== "string" ||
            !Object.hasOwn(operations, operation)
          )
            throw new Failure("invalid_input", "unlisted_operation");
          const tool = operations[operation];
          const args = inputFor(tool).safeParse(input);
          if (!args.success) throw new Failure("invalid_input", "arguments");
          const value =
            tool === "search_threads"
              ? await search(args.data, signal, hiddenLabels, omitted, hooks)
              : await call(operation, tool, args.data, signal, hooks);
          return value as McpValue<O>;
        }),
      );
      return outcome.ok && omitted.length > 0 ? { ...outcome, omitted } : outcome;
    },
    async write<T extends McpWriteTool>(
      tool: T,
      input: McpWriteInput<T>,
      signal: AbortSignal,
      hooks: McpWriteHooks,
    ): Promise<McpWriteResult<McpWriteValue<T>>> {
      const state = { dispatched: false };
      try {
        const value = await accountCall(options.account, "write", signal, async () => {
          if (options.server !== "gmail" || !isMcpWriteTool(tool))
            throw new Failure("invalid_input", "unlisted_operation");
          const args = inputFor(tool).safeParse(input);
          if (!args.success) throw new Failure("invalid_input", "arguments");
          return writeCall(tool, args.data as Record<string, unknown>, signal, hooks, state);
        });
        return { ok: true, value };
      } catch (error) {
        const detail =
          error instanceof Failure || error instanceof AdmissionRefusal
            ? error.detail
            : state.dispatched
              ? new Failure("outcome_unknown", "unexpected_shape").detail
              : incompatible("unexpected_shape").detail;
        return { ok: false, error: detail, dispatched: state.dispatched };
      }
    },
  };
}
