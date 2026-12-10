/**
 * What views conclude from a failed request (#5429, #5467, #5474), rendered
 * in happy-dom against a real root. Only the transport is a fixture: a
 * request passed through `BrainUiRootOptions.request`, or an api passed
 * through `BrainUiRootOptions.api` built on one. A sign-out is the root's own
 * auth state, its phase leaving `active`; an abort or a 401 that ends no
 * sign-in is shown in words that claim no cause. Odysseus fixtures only.
 */
import { registerRequestFailureDom, unregisterRequestFailureDom } from "./request-failure-dom.js";
import { overlayGeometry } from "./overlay-geometry.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render as renderDom,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import type { ReactNode } from "react";
import type { InboxActionItem } from "@schlessera/brain-ui-sdk/protocol";
import { createBrainUiRoot, type BrainUiRoot, type BrainUiRootOptions } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainApi } from "../../src/lib/api-client.js";
import {
  MarkedUntrustedList,
  UntrustedMarksProvider,
  useUntrustedToolbar,
} from "../../src/components/files/untrusted-marks.js";
import { HygienePrivateDetails } from "../../src/components/activity/hygiene-private-details.js";
import type { HygieneController } from "../../src/components/activity/hygiene-review.js";
import { DraftIndicator } from "../../src/components/chat/draft-indicator.js";
import { MediaFinding } from "../../src/components/activity/hygiene-media.js";
import { SearchPanel } from "../../src/components/quick-actions/search-modal.js";
import { watchdogMs } from "../../../../scripts/test-deadlines.js";
import { until } from "../../../../tests/helpers/until.js";

const LOOM = "notes/penelope-loom.md";
const JULY_12 = Date.UTC(2026, 6, 12, 9);
const ITHACA = "odysseus-ithaca";
const ACCOUNT = "odysseus-key";

type Route = (init: RequestInit | undefined) => Response | Promise<Response>;

/** A transport that answers from a route table, keyed `METHOD /path`. Anything else is the host's not-found. */
function transport(routes: Record<string, Route>): NonNullable<BrainUiRootOptions["request"]> {
  return async (url, init) => {
    const route = routes[`${init?.method ?? "GET"} ${new URL(url, "http://localhost").pathname}`];
    return route ? route(init) : Response.json({ error: "not_found" }, { status: 404 });
  };
}
/** What a transport throws when it cancels a request for its own reasons. */
const transportAbort = () => new DOMException("The rowers stopped mid-stroke", "AbortError");
const unauthorized = () => Response.json({ error: "Authentication required" }, { status: 401 });

let roots: BrainUiRoot[] = [];
let restoreGeometry: () => void = () => {};
const socketDescriptor = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
beforeAll(registerRequestFailureDom);
beforeEach(() => {
  restoreGeometry = overlayGeometry();
});
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  restoreGeometry();
  if (socketDescriptor) Object.defineProperty(globalThis, "WebSocket", socketDescriptor);
});
afterAll(unregisterRequestFailureDom);

function boot(options: BrainUiRootOptions): BrainUiRoot {
  const root = createBrainUiRoot({ storage: null, ...options });
  roots.push(root);
  return root;
}
/** A signed-in root: a 401 or an expiry ends this sign-in. A root never signed in has none to end. */
function signIn(root: BrainUiRoot): void {
  root.stores.connection.getState().setVpnStatus("connected", ACCOUNT);
}
const phase = (root: BrainUiRoot) => root.authLock.state.getState().phase;
const render = (root: BrainUiRoot, node: ReactNode) =>
  renderDom(<BrainUiProvider root={root}>{node}</BrainUiProvider>);
const text = (view: RenderResult) => view.baseElement.textContent ?? "";
/** A wait for something the page draws. Its bound is a watchdog, not a product timing. */
const drawn = (assertion: () => void) => waitFor(assertion, { timeout: watchdogMs(5_000) });

/**
 * Count the requests a view sent through `root.request` that have not come
 * back to it yet, a body read included. It only watches: every call and
 * body read passes through unchanged. The untrusted-marks views decide what
 * a reply means as soon as it is back, with no wait of their own.
 */
function watchRequests(root: BrainUiRoot): () => number {
  let out = 0;
  const send = root.request;
  const back = <T,>(promise: Promise<T>): Promise<T> => {
    out++;
    return promise.finally(() => {
      out--;
    });
  };
  root.request = (url, init) =>
    back(send(url, init)).then(
      (response) =>
        new Proxy(response, {
          get(target, property) {
            const value: unknown = Reflect.get(target, property, target);
            if (typeof value !== "function") return value;
            return property === "json" ? () => back(value.call(target)) : value.bind(target);
          },
        }),
    );
  return () => out;
}
/**
 * Wait until every request the views sent is back with them, then let React
 * draw what the replies caused, again while that drawing sends more. From
 * here a state the test forbids would already be on the page.
 */
async function settled(out: () => number): Promise<void> {
  do
    await act(async () => {
      await until(() => out() === 0, "every request back with its view");
    });
  while (out() > 0);
}

describe("the Marked untrusted list", () => {
  const List = () => (
    <UntrustedMarksProvider>
      <MarkedUntrustedList onAllFiles={() => {}} onFind={() => {}} />
    </UntrustedMarksProvider>
  );
  const loading = (view: RenderResult) =>
    view.baseElement.querySelector('[aria-label="Loading marked files"]');

  test("an abort the transport chose, while the sign-in stays active, is no sign-out: the list says it couldn't load", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": () => {
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const view = render(root, <List />);
    await settled(out);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(view), "LIST_ABORT_NAMES_NO_CAUSE").toContain("Couldn't load this list.");
    expect(loading(view), "LIST_ABORT_DOES_NOT_WAIT_FOR_SIGN_IN").toBeNull();
    expect(text(view)).not.toContain("Can't reach your brain");
  });

  test("a 401 on a root with no sign-in to end is no sign-out either", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": unauthorized }) });
    const out = watchRequests(root);
    const view = render(root, <List />);
    await settled(out);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(text(view), "LIST_COLD_401_NAMES_NO_CAUSE").toContain("Couldn't load this list.");
    expect(loading(view), "LIST_COLD_401_DOES_NOT_WAIT").toBeNull();
  });

  test("a 401 that ends the sign-in is a sign-out: the list waits for the sign-in and claims nothing", async () => {
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": unauthorized }) });
    const out = watchRequests(root);
    signIn(root);
    const view = render(root, <List />);
    await settled(out);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(loading(view), "SIGNED_OUT_LIST_WAITS").not.toBeNull();
    expect(text(view), "SIGNED_OUT_LIST_CLAIMS_NOTHING").not.toContain("Couldn't load this list.");
    expect(text(view)).not.toContain("Can't reach your brain");
  });

  test("a sign-in that ends while the list's body is decoded is a sign-out, not a host without the list", async () => {
    // Every list read answers in full, but its body is held until the test lets it go.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let decoding = 0;
    const held = () => {
      const response = Response.json({ marks: [], canClear: true });
      const decode = response.json.bind(response);
      Object.defineProperty(response, "json", {
        configurable: true,
        writable: true,
        value: async () => {
          decoding++;
          await gate;
          return decode();
        },
      });
      return response;
    };
    const root = boot({ request: transport({ "GET /api/files/untrusted/list": held }) });
    const out = watchRequests(root);
    signIn(root);
    const view = render(root, <List />);
    // The provider and the list each read once: both bodies are being decoded.
    await act(async () => {
      await until(() => decoding === 2, "both list reads decoding their bodies");
    });
    await act(async () => {
      void root.authLock.expire();
      release();
    });
    await settled(out);
    await drawn(() => expect(phase(root), "SIGN_IN_ENDED").toBe("locked"));
    expect(loading(view), "DECODE_SIGN_OUT_LIST_WAITS").not.toBeNull();
    expect(text(view), "DECODE_SIGN_OUT_CLAIMS_NOTHING").not.toContain("Can't reach your brain");
    expect(text(view)).not.toContain("Couldn't load this list.");
  });

  /**
   * Answers the list cannot use. The host answered each one, so none of them
   * says the brain can't be reached (#5474).
   */
  const ANSWERED: Record<string, Route> = {
    "a 500": () => Response.json({ error: "internal_error" }, { status: 500 }),
    "a 404 without the route's own error": () => new Response("No such harbour", { status: 404 }),
    "a 404 with the route's own error": () =>
      Response.json({ error: "not_found" }, { status: 404 }),
    "a 405": () => new Response(null, { status: 405 }),
    "a 200 whose body is not the list": () => Response.json({ rows: "Penelope's loom" }),
  };
  for (const [answer, reply] of Object.entries(ANSWERED)) {
    test(`${answer} is an answer: the list says it couldn't load, never that the brain can't be reached`, async () => {
      const root = boot({ request: transport({ "GET /api/files/untrusted/list": reply }) });
      const out = watchRequests(root);
      signIn(root);
      const view = render(root, <List />);
      await settled(out);
      expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
      expect(text(view), "ANSWERED_LIST_CLAIMS_NO_UNREACHABLE_BRAIN").not.toContain(
        "Can't reach your brain right now.",
      );
      expect(text(view), "ANSWERED_LIST_NAMES_NO_CAUSE").toContain("Couldn't load this list.");
      expect(
        view.queryAllByRole("button", { name: "Try again" }),
        "ANSWERED_LIST_OFFERS_RETRY",
      ).toHaveLength(1);
    });
  }

  test("no answer at all is the one failure where the list says the brain can't be reached", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": () => {
          throw new TypeError("The ship is lost at sea.");
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const view = render(root, <List />);
    await settled(out);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(view), "NO_ANSWER_SAYS_UNREACHABLE").toContain("Can't reach your brain right now.");
    expect(
      view.queryAllByRole("button", { name: "Try again" }),
      "NO_ANSWER_OFFERS_RETRY",
    ).toHaveLength(1);
  });
});

describe("one file's untrusted mark", () => {
  function Toolbar() {
    const { control, cue } = useUntrustedToolbar(LOOM, true, "penelope-loom.md", () => {});
    return (
      <div data-toolbar="">
        {control}
        {cue}
      </div>
    );
  }
  const view = (root: BrainUiRoot) =>
    render(
      root,
      <UntrustedMarksProvider>
        <Toolbar />
      </UntrustedMarksProvider>,
    );
  const list = () => Response.json({ marks: [], canClear: true });
  const detail = (marked: boolean) =>
    Response.json(
      marked
        ? { path: LOOM, marked: true, markedAt: JULY_12, missing: false, canClear: true }
        : { path: LOOM, marked: false, canClear: true },
    );
  const announced = (page: RenderResult) =>
    page.baseElement.querySelector("[data-untrusted-announcer]")?.textContent;
  /** The dialog's failure line, or null while it shows none. */
  const failure = (page: RenderResult) =>
    page.baseElement.querySelector('dialog [role="alert"]')?.textContent ?? null;

  /**
   * Open the confirmation from the toolbar's control and confirm it. `out`
   * counts the requests still on their way back; the dialog sends its own
   * once confirmed.
   */
  async function confirm(
    page: RenderResult,
    out: () => number,
    control: string,
    action: string,
  ): Promise<void> {
    await settled(out);
    fireEvent.click(page.getByRole("button", { name: control }));
    const button = () =>
      page.queryAllByRole("button", { name: action }).find((element) => element.closest("dialog"));
    await drawn(() => expect(button(), "THE_CONFIRMATION_OPENED").toBeDefined());
    fireEvent.click(button()!);
    await settled(out);
  }

  test("an abort the transport chose, while the sign-in stays active, is no sign-out: the mark couldn't be checked", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => {
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await settled(out);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(page), "DETAIL_ABORT_NAMES_NO_CAUSE").toContain(
      "Couldn't check the untrusted mark",
    );
  });

  test("a sign-in that ends while the mark is read is a sign-out: no cue and no control", async () => {
    let root!: BrainUiRoot;
    root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => {
          void root.authLock.expire();
          return detail(false);
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await settled(out);
    // The end of a sign-in saves local work before it locks: wait for the lock itself.
    await drawn(() => expect(phase(root), "SIGN_IN_ENDED").toBe("locked"));
    expect(
      page.baseElement.querySelector("[data-untrusted-unknown]"),
      "SIGNED_OUT_DETAIL_CLAIMS_NOTHING",
    ).toBeNull();
    expect(
      page.baseElement.querySelector("[data-untrusted-control]"),
      "SIGNED_OUT_DETAIL_OFFERS_NOTHING",
    ).toBeNull();
  });

  test("a 401 that ends the sign-in is a sign-out: no cue and no control", async () => {
    // One read, so its own 401 decides: the list beside it reads twice, and its later read is refused before it is sent.
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": unauthorized,
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await settled(out);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(
      page.baseElement.querySelector("[data-untrusted-unknown]"),
      "SIGNED_OUT_401_DETAIL_CLAIMS_NOTHING",
    ).toBeNull();
    expect(
      page.baseElement.querySelector("[data-untrusted-control]"),
      "SIGNED_OUT_401_DETAIL_OFFERS_NOTHING",
    ).toBeNull();
  });

  test("a mark whose reply the transport aborted, while the sign-in stays active, is settled by a read, not dropped as a sign-out", async () => {
    let marked = false;
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(marked),
        // The host applied the mark; the transport cancelled before its reply came back.
        "PUT /api/files/untrusted": () => {
          marked = true;
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await confirm(page, out, "Mark untrusted", "Mark untrusted");
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(
      page.baseElement.querySelector("[data-untrusted-cue]"),
      "ABORTED_MARK_SETTLED_BY_READ",
    ).not.toBeNull();
    expect(announced(page), "ABORTED_MARK_ANNOUNCED").toBe("penelope-loom.md marked untrusted");
  });

  test("a mark the read shows was not applied says so, and names no cause: the host was just reached", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(false),
        // The transport cancelled before the host applied anything.
        "PUT /api/files/untrusted": () => {
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await confirm(page, out, "Mark untrusted", "Mark untrusted");
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(failure(page), "UNAPPLIED_MARK_NAMES_NO_CAUSE").toBe(
      "Couldn't make the change. Nothing has changed yet.",
    );
    expect(
      page
        .queryAllByRole("button", { name: "Try again" })
        .filter((element) => element.closest("dialog")),
      "UNAPPLIED_MARK_OFFERS_RETRY",
    ).toHaveLength(1);
    expect(
      page.baseElement.querySelector("[data-untrusted-cue]"),
      "UNAPPLIED_MARK_SHOWS_NO_CUE",
    ).toBeNull();
  });

  test("a mark the host answered with an error status, then the read shows not applied, names no cause either", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(false),
        "PUT /api/files/untrusted": () =>
          Response.json({ error: "internal_error" }, { status: 500 }),
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await confirm(page, out, "Mark untrusted", "Mark untrusted");
    expect(failure(page), "UNCERTAIN_MARK_NAMES_NO_CAUSE").toBe(
      "Couldn't make the change. Nothing has changed yet.",
    );
  });

  test("a mark never sent, because the device is offline, still says the brain could not be reached", async () => {
    let sent = 0;
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(false),
        "PUT /api/files/untrusted": () => {
          sent++;
          return detail(true);
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    const own = Object.getOwnPropertyDescriptor(navigator, "onLine");
    try {
      await settled(out);
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
      await confirm(page, out, "Mark untrusted", "Mark untrusted");
    } finally {
      if (own) Object.defineProperty(navigator, "onLine", own);
      else delete (navigator as { onLine?: boolean }).onLine;
    }
    expect(sent, "OFFLINE_MARK_NOT_SENT").toBe(0);
    expect(failure(page), "OFFLINE_MARK_KEEPS_UNREACHABLE").toBe(
      "Couldn't reach your brain. Nothing has changed yet.",
    );
  });

  test("a clear whose reply the transport aborted, while the sign-in stays active, is settled by a read", async () => {
    let marked = true;
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(marked),
        // The host cleared the mark; the transport cancelled before its reply came back.
        "DELETE /api/files/untrusted": () => {
          marked = false;
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await confirm(page, out, "Untrusted: clear mark", "Clear mark");
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(announced(page), "ABORTED_CLEAR_SETTLED_BY_READ").toBe("Untrusted mark cleared");
    expect(
      page.baseElement.querySelector("[data-untrusted-cue]"),
      "ABORTED_CLEAR_REMOVES_THE_CUE",
    ).toBeNull();
    expect(
      page.baseElement.querySelector("dialog[open]"),
      "ABORTED_CLEAR_CLOSES_THE_DIALOG",
    ).toBeNull();
  });

  test("a clear the read shows was not applied says so, and names no cause", async () => {
    const root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => detail(true),
        // The transport cancelled before the host cleared anything.
        "DELETE /api/files/untrusted": () => {
          throw transportAbort();
        },
      }),
    });
    const out = watchRequests(root);
    signIn(root);
    const page = view(root);
    await confirm(page, out, "Untrusted: clear mark", "Clear mark");
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(failure(page), "UNAPPLIED_CLEAR_NAMES_NO_CAUSE").toBe(
      "Couldn't make the change. Nothing has changed yet.",
    );
    expect(
      page.baseElement.querySelector("[data-untrusted-cue]"),
      "UNAPPLIED_CLEAR_KEEPS_THE_CUE",
    ).not.toBeNull();
  });

  /**
   * A mark or a clear whose reply the transport aborted, then the read that
   * settles it. `reread` answers that read: the first detail read, before
   * the change was sent, is always the file's mark as it was.
   */
  function rereadAfter(
    intent: "mark" | "clear",
    reread: (root: BrainUiRoot) => Response,
  ): BrainUiRoot {
    let sent = false;
    let root!: BrainUiRoot;
    root = boot({
      request: transport({
        "GET /api/files/untrusted/list": list,
        "GET /api/files/untrusted": () => (sent ? reread(root) : detail(intent === "clear")),
        [intent === "mark" ? "PUT /api/files/untrusted" : "DELETE /api/files/untrusted"]: () => {
          sent = true;
          throw transportAbort();
        },
      }),
    });
    return root;
  }
  const endSignIn = (marked: boolean) => (root: BrainUiRoot) => {
    void root.authLock.expire();
    return detail(marked);
  };
  /** The toolbar control that opens each confirmation, and the confirmation's action. */
  const control = {
    mark: { name: "Mark untrusted", action: "Mark untrusted" },
    clear: { name: "Untrusted: clear mark", action: "Clear mark" },
  } as const;

  for (const intent of ["mark", "clear"] as const) {
    test(`a sign-in that ends while a ${intent}'s re-read is out is a sign-out: the dialog closes and says nothing`, async () => {
      const root = rereadAfter(intent, endSignIn(intent === "clear"));
      const out = watchRequests(root);
      signIn(root);
      const page = view(root);
      await confirm(page, out, control[intent].name, control[intent].action);
      await drawn(() => expect(phase(root), "SIGN_IN_ENDED").toBe("locked"));
      expect(failure(page), "SIGNED_OUT_REREAD_CLAIMS_NOTHING").toBeNull();
      expect(
        page.baseElement.querySelector("dialog[open]"),
        "SIGNED_OUT_REREAD_CLOSES_THE_DIALOG",
      ).toBeNull();
    });

    test(`a ${intent}'s re-read that fails while the sign-in stays active is no sign-out: the dialog still couldn't check`, async () => {
      const root = rereadAfter(intent, () => {
        throw transportAbort();
      });
      const out = watchRequests(root);
      signIn(root);
      const page = view(root);
      await confirm(page, out, control[intent].name, control[intent].action);
      expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
      expect(failure(page), "ACTIVE_REREAD_STILL_UNKNOWN").toBe("Still couldn't check. Try again.");
      expect(
        page.baseElement.querySelector("dialog[open]"),
        "ACTIVE_REREAD_KEEPS_THE_DIALOG",
      ).not.toBeNull();
    });
  }
});

describe("a managed worktree's private details", () => {
  const item = { id: "hygiene-ithaca-raft" } as InboxActionItem;
  const controller = {
    refresh: async () => {},
    command: async () => {},
  } as unknown as HygieneController;
  const DETAILS = "GET /api/hygiene/review/details/hygiene-ithaca-raft";
  /** An api passed to the root, built on its own transport. */
  function withApi(
    routes: Record<string, Route>,
    override: Partial<ReturnType<typeof createBrainApi>> = {},
  ): BrainUiRoot {
    const request = transport(routes);
    const root = boot({ request, api: { ...createBrainApi(() => "/api", request), ...override } });
    root.stores.inbox.setState({ online: true });
    return root;
  }
  const region = (page: RenderResult) =>
    page.baseElement.querySelector<HTMLElement>('[role="region"][aria-label="Private details"]')!;
  /** Open the details, and wait until they stop loading: the read is over and its outcome drawn. */
  async function open(root: BrainUiRoot, ended = "THE_READ_ENDED"): Promise<RenderResult> {
    const page = render(root, <HygienePrivateDetails item={item} controller={controller} />);
    fireEvent.click(page.getByRole("button", { name: "Private details" }));
    expect(region(page).getAttribute("aria-busy"), "THE_READ_STARTED").toBe("true");
    await drawn(() => expect(region(page).getAttribute("aria-busy"), ended).toBeNull());
    return page;
  }

  test("an abort the injected api chose, while the sign-in stays active, is no sign-out: the details say they couldn't load", async () => {
    const root = withApi({}, { hygieneDetails: () => Promise.reject(transportAbort()) });
    signIn(root);
    const page = await open(root);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(region(page).hidden, "ABORTED_DETAILS_STAY_OPEN").toBe(false);
    expect(region(page).textContent, "ABORTED_DETAILS_NAME_NO_CAUSE").toContain(
      "Couldn't load the details. Nothing was changed.",
    );
    expect(region(page).textContent).not.toContain("Can't reach your brain");
  });

  test("a 401 on a root with no sign-in to end is no sign-out either", async () => {
    const root = withApi({ [DETAILS]: unauthorized });
    const page = await open(root);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(region(page).textContent, "COLD_401_DETAILS_NAME_NO_CAUSE").toContain(
      "Couldn't load the details. Nothing was changed.",
    );
  });

  test("a 401 that ends the sign-in is a sign-out: the details close and say nothing", async () => {
    const root = withApi({ [DETAILS]: unauthorized });
    signIn(root);
    const page = await open(root);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(region(page).hidden, "SIGNED_OUT_DETAILS_CLOSE").toBe(true);
    expect(region(page).textContent, "SIGNED_OUT_DETAILS_SAY_NOTHING").toBe("");
  });

  /**
   * Rejection reasons that throw as the details examine them. What they throw
   * is named for the one way it can reach the test runner: out of the load,
   * which nobody awaits, as an unhandled rejection that fails the test.
   */
  const ESCAPED = "UNREADABLE_REASON_ESCAPED_THE_LOAD";
  const unreadable = {
    "whose prototype lookup throws": () =>
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error(ESCAPED);
          },
        },
      ),
    "whose status throws as it is read": () =>
      Object.defineProperty(new Error("Scylla took the status"), "status", {
        get() {
          throw new Error(ESCAPED);
        },
      }),
  };
  for (const [shape, reason] of Object.entries(unreadable)) {
    test(`a rejection ${shape} ends the load with words that claim no cause`, async () => {
      const root = withApi({}, { hygieneDetails: () => Promise.reject(reason()) });
      signIn(root);
      const page = await open(root, "UNREADABLE_REASON_ENDS_THE_LOAD");
      expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
      expect(region(page).hidden, "UNREADABLE_REASON_KEEPS_THE_DETAILS_OPEN").toBe(false);
      expect(region(page).textContent, "UNREADABLE_REASON_NAMES_NO_CAUSE").toContain(
        "Couldn't load the details. Nothing was changed.",
      );
    });
  }
});

describe("the draft indicator's Check again", () => {
  class FixtureSocket {
    static last: FixtureSocket | undefined;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror = null;
    constructor() {
      FixtureSocket.last = this;
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "" } as CloseEvent);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    deliver(frame: unknown) {
      this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
    }
  }

  /**
   * A draft whose save answer never came back, open in its indicator's
   * details, then Check again, waited for until the check is over and its
   * result drawn. `socketClosed`: the socket is gone before the check, so
   * the root holds no sign-in a 401 could end.
   */
  async function checkAgain(read: Route, { socketClosed = false } = {}) {
    const request = transport({ "GET /api/drafts": () => Response.json({ drafts: [] }) });
    const root = boot({
      request: async (url, init) => {
        const path = new URL(url, "http://localhost").pathname;
        const method = init?.method ?? "GET";
        // Every save is sent and its answer lost: the draft stays unconfirmed.
        if (method === "PUT" && path.startsWith("/api/drafts/"))
          throw new TypeError("fetch failed");
        if (method === "GET" && path.startsWith("/api/drafts/")) return read(init);
        return request(url, init);
      },
      config: { backendUrl: "https://ithaca-harbour.example" },
    });
    globalThis.WebSocket = FixtureSocket as unknown as typeof WebSocket;
    root.connection.connect();
    const socket = FixtureSocket.last!;
    socket.open();
    act(() =>
      socket.deliver({
        type: "server_hello",
        protocolRev: 5,
        capabilities: { chatRequestAck: true, sessionDrafts: true },
      }),
    );
    const drafts = () => root.stores.drafts.getState();
    const id = drafts().idFor(ITHACA);
    act(() => drafts().edit(id, ITHACA, { text: "Steer closer to Scylla." }));
    await waitFor(
      () =>
        expect(drafts().drafts[id]?.failure, "THE_SAVE_ANSWER_WAS_LOST").toEqual({
          kind: "unsaved",
          lost: true,
        }),
      { timeout: watchdogMs(5_000) },
    );
    const page = render(root, <DraftIndicator draftId={id} queued={[]} online />);
    if (socketClosed) {
      act(() => socket.close());
      expect(root.stores.connection.getState().wsStatus, "NO_SOCKET").not.toBe("connected");
    }
    fireEvent.click(page.baseElement.querySelector<HTMLElement>(".bk-status-indicator-btn")!);
    const check = () =>
      page.baseElement.querySelector<HTMLElement>('[data-draft-action="check"] [role="button"]');
    await drawn(() => expect(check(), "CHECK_AGAIN_OFFERED").not.toBeNull());
    fireEvent.click(check()!);
    expect(check()?.textContent, "THE_CHECK_STARTED").toBe("Checking…");
    // The control offers Check again once more when the check is over, in the same render as its result.
    await drawn(() => expect(check()?.textContent, "THE_CHECK_ENDED").toBe("Check again"));
    const checked = [...page.baseElement.querySelectorAll(".bk-status-facts > div")].find(
      (row) => row.querySelector("dt")?.textContent === "Checked",
    );
    return { root, page, checked: checked?.querySelector("dd")?.textContent ?? null };
  }

  test("an error status is not shown as an unreachable brain", async () => {
    const { root, page, checked } = await checkAgain(() =>
      Response.json({ error: "internal_error" }, { status: 500 }),
    );
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(checked, "ERROR_STATUS_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
    expect(text(page)).not.toContain("Couldn't reach the brain");
  });

  test("a 401 on a root with no sign-in to end is not shown as an unreachable brain", async () => {
    const { root, checked } = await checkAgain(unauthorized, { socketClosed: true });
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(checked, "COLD_401_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
  });

  test("an abort the transport chose, while the sign-in stays active, is no sign-out, in words that claim no cause", async () => {
    const { root, checked } = await checkAgain(() => {
      throw transportAbort();
    });
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(checked, "ABORT_CLAIMS_NO_CAUSE").toBe("Couldn't check. Try again.");
  });

  test("a 401 that ends the sign-in is a sign-out: the check says nothing", async () => {
    const { root, page, checked } = await checkAgain(unauthorized);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(checked, "SIGNED_OUT_CHECK_SAYS_NOTHING").toBeNull();
    expect(text(page)).not.toContain("Couldn't reach the brain");
  });
});

describe("a file's load", () => {
  const RAFT = "notes/raft-plans.md";
  /** A brain whose file content answers with `content`; the tree around it loads. */
  const files = (content: Route) =>
    transport({
      "GET /api/files/resolve": () => Response.json({ ancestors: [] }),
      "GET /api/files/tree": () => Response.json({ entries: [] }),
      "GET /api/files/content": content,
    });
  const failed = (root: BrainUiRoot) => ({
    kind: root.stores.file.getState().contentFailure?.kind,
    words: root.stores.file.getState().contentError,
  });

  test("a 401 on a root with no sign-in to end is no sign-out: the file couldn't be opened", async () => {
    const root = boot({ request: files(unauthorized) });
    await root.stores.file.getState().openFile(RAFT);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(failed(root), "COLD_401_FILE_NAMES_NO_CAUSE").toEqual({
      kind: "unknown",
      words: "Couldn't open this file.",
    });
  });

  test("a 401 that ends the sign-in is a sign-out: sign in to open this file", async () => {
    const root = boot({ request: files(unauthorized) });
    signIn(root);
    await root.stores.file.getState().openFile(RAFT);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(failed(root), "SIGNED_OUT_FILE_ASKS_FOR_SIGN_IN").toEqual({
      kind: "unauthenticated",
      words: "Sign in to open this file.",
    });
  });

  /** A file that opens, then its preview check: a HEAD on its raw bytes that answers 401. */
  async function previewChecked(root: BrainUiRoot): Promise<void> {
    await root.stores.file.getState().openFile(RAFT);
    const content = root.stores.file.getState().currentContent;
    expect(content?.path, "THE_FILE_OPENED").toBe(RAFT);
    await root.stores.file.getState().checkPreview(content!);
  }
  const opens = () =>
    transport({
      "GET /api/files/resolve": () => Response.json({ ancestors: [] }),
      "GET /api/files/tree": () => Response.json({ entries: [] }),
      "GET /api/files/content": () =>
        Response.json({ path: RAFT, kind: "binary", mime: "application/pdf", size: 42, mtime: 0 }),
      "HEAD /api/files/content": () => new Response(null, { status: 401 }),
    });

  test("a preview check's 401 on a root with no sign-in to end is no sign-out either", async () => {
    const root = boot({ request: opens() });
    await previewChecked(root);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(failed(root), "COLD_401_PREVIEW_CHECK_NAMES_NO_CAUSE").toEqual({
      kind: "unknown",
      words: "Couldn't open this file.",
    });
  });

  test("a preview check's 401 that ends the sign-in is a sign-out", async () => {
    const root = boot({ request: opens() });
    signIn(root);
    await previewChecked(root);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(failed(root), "SIGNED_OUT_PREVIEW_CHECK_ASKS_FOR_SIGN_IN").toEqual({
      kind: "unauthenticated",
      words: "Sign in to open this file.",
    });
  });
});

describe("a media finding's preview", () => {
  const TIDES = "inbox/ithaca-tide-table.dat";
  const item = {
    id: "hygiene-ithaca-tides",
    version: 1,
    status: "pending",
    queue: "actions",
    payload: { detail: TIDES },
    options: [{ id: "media-delete", label: "Delete" }],
    hygiene: { finding: { path: TIDES } },
  } as unknown as InboxActionItem;
  const controller = {
    refresh: async () => {},
    command: async () => {},
    onSent: () => {},
    focus: 0,
  } as unknown as HygieneController;
  const PREVIEW = "POST /api/hygiene/review/preview";
  const alert = (page: RenderResult) =>
    page.baseElement.querySelector("[data-media-alert]")?.textContent ?? "";
  /** Choose Delete, which previews at once, and wait until the preview has failed and says so. */
  async function preview(root: BrainUiRoot): Promise<RenderResult> {
    const page = render(root, <MediaFinding item={item} controller={controller} />);
    fireEvent.click(page.getByRole("radio", { name: "Delete" }));
    await drawn(() => expect(alert(page), "THE_PREVIEW_FAILED").not.toBe(""));
    return page;
  }

  test("a 401 on a root with no sign-in to end is no sign-out: the preview couldn't be prepared", async () => {
    const root = boot({ request: transport({ [PREVIEW]: unauthorized }) });
    const page = await preview(root);
    expect(phase(root), "NO_SIGN_IN_ENDED").toBe("active");
    expect(alert(page), "COLD_401_PREVIEW_NAMES_NO_CAUSE").toBe(
      "Couldn't prepare a preview. Nothing was changed.",
    );
  });

  test("a 401 that ends the sign-in is a sign-out: the preview says so", async () => {
    const root = boot({ request: transport({ [PREVIEW]: unauthorized }) });
    signIn(root);
    const page = await preview(root);
    expect(phase(root), "SIGN_IN_ENDED").toBe("locked");
    expect(alert(page), "SIGNED_OUT_PREVIEW_SAYS_SIGNED_OUT").toBe(
      "You're signed out or this device can't review. Nothing was changed.",
    );
  });

  test("the host's own review-authority 403 while the sign-in stays active names the authority, not a sign-out", async () => {
    const root = boot({
      request: transport({
        [PREVIEW]: () => Response.json({ error: "Unauthorized" }, { status: 403 }),
      }),
    });
    signIn(root);
    const page = await preview(root);
    expect(phase(root), "SIGN_IN_STAYS_ACTIVE").toBe("active");
    expect(alert(page), "ROUTE_403_NAMES_REVIEW_AUTHORITY").toBe(
      "This device can't review. Nothing was changed.",
    );
  });

  test("a 403 without the host's own refusal names no cause", async () => {
    const root = boot({
      request: transport({ [PREVIEW]: () => new Response("Forbidden", { status: 403 }) }),
    });
    signIn(root);
    const page = await preview(root);
    expect(phase(root), "SIGN_IN_STAYS_ACTIVE").toBe("active");
    expect(alert(page), "UNNAMED_403_NAMES_NO_CAUSE").toBe(
      "Couldn't prepare a preview. Nothing was changed.",
    );
  });
});

describe("the search panel", () => {
  const SEARCH = "GET /api/brain/search";
  /**
   * Open the panel, type a query and wait until the search has been sent and
   * its failure has reached the panel: the transport answers at once, and a
   * timer turn later every step after it has run.
   */
  async function search(root: BrainUiRoot, sent: () => number): Promise<RenderResult> {
    const page = render(root, <SearchPanel open onClose={() => {}} />);
    type(page.getByPlaceholderText("Search your brain...") as HTMLInputElement, "loom");
    await act(async () => {
      await until(() => sent() === 1, "the search sent");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return page;
  }
  /**
   * Type into a controlled input. happy-dom's value tracker does not drive
   * React's onChange (`changeControlledInput`, in `smoke-harness.tsx`, says
   * so), so this calls the mounted input's own handler: the panel still owns
   * every step that follows.
   */
  function type(input: HTMLInputElement, value: string): void {
    const props = Object.entries(input).find(([key]) => key.startsWith("__reactProps$"))?.[1] as
      | { onChange?: (event: unknown) => void }
      | undefined;
    if (!props?.onChange) throw new Error("the search field has no onChange handler");
    act(() => props.onChange!({ target: { value } }));
  }

  test("an abort the transport chose, while the sign-in stays active, is no superseded search: the panel says it failed", async () => {
    let sent = 0;
    const root = boot({
      request: transport({
        [SEARCH]: () => {
          sent++;
          throw transportAbort();
        },
      }),
    });
    signIn(root);
    const page = await search(root, () => sent);
    expect(phase(root), "SIGN_IN_STILL_ACTIVE").toBe("active");
    expect(text(page), "FOREIGN_ABORT_SEARCH_IS_NOT_DROPPED").toContain("Search failed");
    expect(text(page), "FOREIGN_ABORT_SEARCH_NAMES_NO_CAUSE").not.toContain(
      "The rowers stopped mid-stroke",
    );
  });

  test("a sign-in that ends while the search is out is a sign-out: the panel says nothing", async () => {
    let sent = 0;
    let root!: BrainUiRoot;
    root = boot({
      request: transport({
        [SEARCH]: () => {
          sent++;
          void root.authLock.expire();
          return Response.json({ results: [] });
        },
      }),
    });
    signIn(root);
    const page = await search(root, () => sent);
    await drawn(() => expect(phase(root), "SIGN_IN_ENDED").toBe("locked"));
    expect(text(page), "SIGNED_OUT_SEARCH_SAYS_NOTHING").not.toContain("Search failed");
    expect(text(page)).not.toContain("Account context changed");
  });
});
