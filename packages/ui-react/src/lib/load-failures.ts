import type { BrainUiServices } from "../root.js";
import { ApiRequestError, isBodyFailure } from "./api-client.js";

/**
 * How a load failed, as far as this client can tell (#5464): the request got
 * no answer, the answer could not be read, or the answer had an error
 * status. None of these says who answered or why.
 */
export type LoadFailure =
  | { kind: "unreachable" }
  | { kind: "unreadable" }
  | { kind: "status"; status: number };

/** One report for the connection store's `reportError`. */
export interface LoadReport {
  code: string;
  message: string;
}

/**
 * The kind of a failure that `requestJson` or a `BrainApi` call threw. An
 * error status throws `ApiRequestError`. A 2xx body that could not be read
 * throws its own error, remembered by `isBodyFailure`, or a `SyntaxError`
 * when it is not JSON. Anything else is the request's own failure. A caller
 * that then uses the answer reports a failure of that use as `unreadable`
 * itself: only it knows the call had returned.
 */
export function requestFailure(error: unknown): LoadFailure {
  if (error instanceof ApiRequestError) return { kind: "status", status: error.status };
  if (error instanceof SyntaxError || isBodyFailure(error)) return { kind: "unreadable" };
  return { kind: "unreachable" };
}

/**
 * The report of one failed load: one code per kind, as the GitHub detail
 * load reports its own (`detailFailureReport`,
 * `packages/ui-react/src/lib/github-details.ts`). `prefix` names the load in
 * the code and `subject` names what it loads in the words. The words say
 * only what this client saw: no sender, and no cause behind a status. A
 * status has a code of its own only where its meaning is fixed and this
 * client already tells it apart: 401, 403 and 404, as `observedFailure` in
 * `packages/ui-react/src/stores/file-state.ts` does, and any 5xx as a
 * server error. Any other status, such as a 408 or a 429, is only
 * "answered with an error", with its number in the words.
 */
function loadFailureReport(prefix: string, subject: string, failure: LoadFailure): LoadReport {
  const failed = (kind: string, cause: string): LoadReport => ({
    code: `${prefix}_${kind}`,
    message: `${subject} could not be loaded: ${cause}.`,
  });
  if (failure.kind === "unreachable") return failed("UNREACHABLE", "a request got no answer");
  if (failure.kind === "unreadable") return failed("UNREADABLE", "an answer could not be read");
  // The status the answer carried, never the state of a sign-in.
  if (failure.status === 401)
    return failed("UNAUTHORIZED", "a request was answered as unauthorized (HTTP 401)");
  if (failure.status === 403)
    return failed("FORBIDDEN", "a request was answered as forbidden (HTTP 403)");
  if (failure.status === 404)
    return failed("NOT_FOUND", "a request was answered as not found (HTTP 404)");
  if (failure.status >= 500)
    return failed("SERVER_ERROR", `a request was answered with an error (HTTP ${failure.status})`);
  return failed("HTTP_ERROR", `a request was answered with an error (HTTP ${failure.status})`);
}

/**
 * How many failed objects a root remembers. Past that, the one that failed
 * longest ago is forgotten: if it fails again, it reports again, once per
 * kind as before. A diagnostic may repeat; the memory of a long-lived root
 * may not grow without end.
 */
export const FAILED_OBJECTS_KEPT = 256;

/**
 * The failed loads already reported per connection store, by load and
 * object, with each code reported. Each map is in the order the objects last
 * failed, the oldest first.
 */
const reported = new WeakMap<object, Map<string, Set<string>>>();

function report(
  root: Pick<BrainUiServices, "stores">,
  object: string,
  failure: LoadReport | null,
): void {
  try {
    const store = root.stores.connection;
    const objects = reported.get(store) ?? new Map<string, Set<string>>();
    reported.set(store, objects);
    const codes = objects.get(object) ?? new Set<string>();
    objects.delete(object);
    if (!failure) return;
    // Put back last: the object that failed most recently is the last forgotten.
    objects.set(object, codes);
    if (objects.size > FAILED_OBJECTS_KEPT) {
      const [oldest] = objects.keys();
      if (oldest !== undefined) objects.delete(oldest);
    }
    if (codes.has(failure.code)) return;
    codes.add(failure.code);
    store.getState().reportError(failure.code, failure.message);
  } catch {
    /* the view already shows what happened */
  }
}

/**
 * The reports of one kind of load (#5464). `failed` reports a failure once
 * per root, object and code; `loaded` lets every code of that object report
 * again. A root remembers its `FAILED_OBJECTS_KEPT` most recently failed
 * objects, so an object that has not failed for that long may report again.
 * A report that threw still counts as made. Each caller reports after its
 * view has drawn the answer, and only while that view is still there, so a
 * report can never change what it draws. A load with a kind of its own
 * passes a `LoadReport` instead of a `LoadFailure`.
 */
export function loadReports(prefix: string, subject: string) {
  const key = (object: string) => JSON.stringify([prefix, object]);
  return {
    failed(
      root: Pick<BrainUiServices, "stores">,
      object: string,
      failure: LoadFailure | LoadReport,
    ): void {
      report(
        root,
        key(object),
        "code" in failure ? failure : loadFailureReport(prefix, subject, failure),
      );
    },
    loaded(root: Pick<BrainUiServices, "stores">, object: string): void {
      report(root, key(object), null);
    },
  };
}
