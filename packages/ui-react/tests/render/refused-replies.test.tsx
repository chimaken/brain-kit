// Replies to an agent's request that go out from the page itself (#5421): the
// ask card's Dismiss, the mask and markup editors, and the browser's location.
// Every frame goes through a real root and its real BrainUiClient over a fake
// socket, to a current host that holds the client to the turn echo.
//
// Two rules. A reply names the turn its request named, so it still goes out
// when the client has forgotten that turn. And a reply the client does not
// send leaves the request open: the card is not dismissed, the editor stays
// open, and the location answer reports that it did not go out.
//
// The DOM module import MUST stay first: it registers the happy-dom globals
// before the component module bodies run.
import { registerRefusedRepliesDom, unregisterRefusedRepliesDom } from "./refused-replies-dom.js";
registerRefusedRepliesDom();

import { installSmokeHarness, PageSocket, flushPromises, render } from "./smoke-harness.js";
import { describe, expect, test } from "bun:test";
import { act, fireEvent } from "@testing-library/react";
import { BrainUiClient } from "@schlessera/brain-ui-sdk/client";
import {
  ASK_RECEIPTS_CAPABILITY,
  PROTOCOL_REV,
  type ClientMessage,
  type ServerLocationRequest,
} from "@schlessera/brain-ui-sdk/protocol";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { activeChat } from "../../src/stores/chat-store.js";
import { answerLocationRequest } from "../../src/ws-client/location.js";
import { createSocketLease } from "../../src/ws-client/socket-lease.js";

installSmokeHarness(unregisterRefusedRepliesDom);

const TURN = "turn-aeolus";
/** A current host: it speaks first, and refuses a reply that names no turn. */
const ECHO_HOST_HELLO = { type: "server_hello", protocolRev: PROTOCOL_REV, capabilities: {} };
/**
 * How many requests the client remembers (`MAX_TRACKED_REQUESTS`,
 * packages/ui-sdk/src/client/ws-client.ts). This many later requests make it
 * forget the turn of every request before them.
 */
const TRACKED = 256;
/** What the stubbed canvas exports, and so what the mask reply carries. */
const MASK_PNG = "iVBORw0KGgo=";
const POSITION = {
  coords: {
    latitude: 38.4,
    longitude: 20.7,
    accuracy: 12,
    altitude: null,
    altitudeAccuracy: null,
    heading: null,
    speed: null,
  },
  timestamp: 1,
} as GeolocationPosition;

type Frame = Record<string, unknown>;

/**
 * The browser's geolocation, held: each call is kept and answered only when
 * the test says so. The filler requests that crowd out a turn stay unanswered.
 */
function holdGeolocation() {
  const original = Object.getOwnPropertyDescriptor(navigator, "geolocation");
  const calls: { success: PositionCallback; failure?: PositionErrorCallback | null }[] = [];
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: {
      getCurrentPosition: (success: PositionCallback, failure?: PositionErrorCallback | null) => {
        calls.push({ success, failure });
      },
    },
  });
  const restore = () => {
    if (original) Object.defineProperty(navigator, "geolocation", original);
    else Reflect.deleteProperty(navigator, "geolocation");
  };
  return { calls, restore };
}

/** The chat page on a root whose socket is open to a current host, which may offer `capabilities`. */
async function page(capabilities: Record<string, boolean> = {}) {
  globalThis.fetch = (async () =>
    Response.json({
      entries: [],
      providers: [],
      backends: {},
      slugs: {},
      models: [],
      sessions: [],
    })) as unknown as typeof fetch;
  globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
  const geolocation = holdGeolocation();
  const root = createBrainUiRoot({ storage: null });
  const release = root.connection.connect();
  const socket = PageSocket.instances.at(-1)!;
  const deliver = (frame: Frame) => act(() => socket.deliver(frame));
  act(() => {
    socket.open();
    socket.deliver({ ...ECHO_HOST_HELLO, capabilities });
    socket.deliver({ type: "text_delta", text: "Charting the course home." });
    root.connection.flushChatDeltas();
  });
  const view = render(
    <BrainUiProvider root={root}>
      <ChatPage />
    </BrainUiProvider>,
  );
  await act(flushPromises);
  const frames = (type: string) =>
    socket.sent.map((raw) => JSON.parse(raw) as Frame).filter((f) => f.type === type);
  /**
   * A runaway turn asks for more: after this many later requests the client
   * no longer knows the turn of any request before them.
   */
  const crowdOut = () => {
    for (let i = 0; i < TRACKED; i++)
      deliver({ type: "location_request", requestId: `crowd-${i}`, turnId: "turn-crowd" });
  };
  const done = () => {
    try {
      view.unmount();
      release();
      root.dispose();
    } finally {
      geolocation.restore();
    }
  };
  return { root, socket, view, deliver, frames, crowdOut, geolocation, done };
}

/** A send naming no turn, refused: proof the client no longer knows the request's turn. */
function expectForgotten(root: ReturnType<typeof createBrainUiRoot>, probe: ClientMessage): void {
  expect(root.connection.send(probe), "the client has forgotten the request's turn").toBe(false);
}

/**
 * happy-dom draws nothing: a 2D context that accepts every call, and a canvas
 * that exports fixed PNG bytes. The prototype's own descriptors come back
 * afterwards.
 */
function stubCanvas(): () => void {
  const proto = HTMLCanvasElement.prototype;
  const getContext = Object.getOwnPropertyDescriptor(proto, "getContext");
  const toDataURL = Object.getOwnPropertyDescriptor(proto, "toDataURL");
  const context = new Proxy({}, { get: () => () => {}, set: () => true });
  Object.defineProperty(proto, "getContext", {
    configurable: true,
    writable: true,
    value: () => context,
  });
  Object.defineProperty(proto, "toDataURL", {
    configurable: true,
    writable: true,
    value: () => `data:image/png;base64,${MASK_PNG}`,
  });
  return () => {
    for (const [key, descriptor] of [
      ["getContext", getContext],
      ["toDataURL", toDataURL],
    ] as const) {
      if (descriptor) Object.defineProperty(proto, key, descriptor);
      else Reflect.deleteProperty(proto, key);
    }
  };
}

/** The image loads and the user paints one stroke, so the mask can be exported. */
function paint(view: ReturnType<typeof render>): void {
  fireEvent.load(view.container.ownerDocument.querySelector("img[src*='raw=1']")!);
  const canvas = view.container.ownerDocument.querySelector("canvas")!;
  canvas.setPointerCapture = () => {};
  fireEvent.pointerDown(canvas, { clientX: 4, clientY: 4, pointerId: 1 });
  fireEvent.pointerUp(canvas, { pointerId: 1 });
}

const MASK_REQUEST = {
  type: "mask_request",
  requestId: "mask-sail",
  imagePath: "photos/raft-at-ogygia.jpg",
  instruction: "the torn sail",
};
const MARKUP_REQUEST = {
  type: "markup_request",
  requestId: "markup-raft",
  imagePath: "photos/raft-at-ogygia.jpg",
  instruction: "mark where the mast goes",
  width: 640,
  height: 480,
  maxBytes: 52_428_800,
  uploadPath: "/markup/markup-raft",
  sourcePath: "/markup/markup-raft/source",
};
const ASK_REQUEST = {
  type: "ask_user_request",
  requestId: "ask-harbour",
  questions: [
    {
      question: "Which harbour first?",
      header: "Harbour",
      multiSelect: false,
      options: [
        { label: "Ithaca", description: "Home" },
        { label: "Pylos", description: "Nestor's court" },
      ],
    },
  ],
};

describe("ask cancel (#5421)", () => {
  const exchange = (root: ReturnType<typeof createBrainUiRoot>) =>
    activeChat(root.stores.chat.getState())
      .messages.flatMap((m) => m.askUserExchanges ?? [])
      .find((e) => e.requestId === ASK_REQUEST.requestId);
  const dismiss = (view: ReturnType<typeof render>) =>
    view.getAllByRole("button").find((b) => b.textContent === "Dismiss");

  test("Dismiss names the ask's own turn, which the client has forgotten", async () => {
    const p = await page();
    try {
      p.deliver({ ...ASK_REQUEST, turnId: TURN });
      p.crowdOut();
      expectForgotten(p.root, {
        type: "ask_user_cancel",
        requestId: ASK_REQUEST.requestId,
        reason: "probe",
      });
      expect(exchange(p.root)?.turnId, "the card holds its request's turn").toBe(TURN);
      fireEvent.click(dismiss(p.view)!);
      expect(p.frames("ask_user_cancel"), "the cancel names the ask's turn").toEqual([
        {
          type: "ask_user_cancel",
          requestId: ASK_REQUEST.requestId,
          reason: "User dismissed",
          turnId: TURN,
        },
      ]);
      expect(exchange(p.root)?.cancelled, "a cancel that went out dismisses the card").toBe(true);
    } finally {
      p.done();
    }
  });

  test("a cancel the client does not send leaves the card waiting", async () => {
    const p = await page();
    try {
      // An ask that named no turn: a current host refuses a reply naming none,
      // so the client does not send it.
      p.deliver(ASK_REQUEST);
      fireEvent.click(dismiss(p.view)!);
      expect(p.frames("ask_user_cancel"), "nothing went out").toEqual([]);
      expect(exchange(p.root)?.cancelled, "the card is not dismissed").toBeUndefined();
      expect(dismiss(p.view), "the card still offers Dismiss").toBeDefined();
    } finally {
      p.done();
    }
  });

  test("a cancel the client does not send keeps an answer this device could not save", async () => {
    // A host that sends answer receipts: an answer it cannot take now is kept as not saved, not as needing an update.
    const p = await page({ [ASK_RECEIPTS_CAPABILITY]: true });
    try {
      p.deliver(ASK_REQUEST);
      // This root keeps nothing on the device, so the answer is refused as not saved and waits for Try again.
      const sessionId = p.root.stores.chat.getState().activeSessionId;
      await act(async () => {
        await p.root.answers.submit({
          requestId: ASK_REQUEST.requestId,
          sessionId,
          payload: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca" } },
        });
      });
      const delivery = () => p.root.stores.chat.getState().deliveries[ASK_REQUEST.requestId];
      expect(delivery()?.state, "the answer was not saved").toBe("notSaved");
      fireEvent.click(dismiss(p.view)!);
      expect(p.frames("ask_user_cancel"), "nothing went out").toEqual([]);
      expect(delivery()?.state, "the unsaved answer is kept for Try again").toBe("notSaved");
    } finally {
      p.done();
    }
  });
});

describe("mask editor (#5421)", () => {
  test("Use this area and Cancel name the mask request's own turn, which the client has forgotten", async () => {
    const restoreCanvas = stubCanvas();
    const p = await page();
    try {
      p.deliver({ ...MASK_REQUEST, turnId: TURN });
      p.crowdOut();
      expectForgotten(p.root, {
        type: "mask_error",
        requestId: MASK_REQUEST.requestId,
        code: "cancelled",
        message: "probe",
      });
      paint(p.view);
      fireEvent.click(p.view.getByRole("button", { name: "Use this area" }));
      expect(p.frames("mask_response"), "the mask names its request's turn").toEqual([
        {
          type: "mask_response",
          requestId: MASK_REQUEST.requestId,
          maskPng: MASK_PNG,
          turnId: TURN,
        },
      ]);
      expect(
        p.root.stores.mask.getState().request,
        "a mask that went out closes the editor",
      ).toBeNull();

      p.deliver({ ...MASK_REQUEST, requestId: "mask-hull", turnId: TURN });
      p.crowdOut();
      expectForgotten(p.root, {
        type: "mask_error",
        requestId: "mask-hull",
        code: "cancelled",
        message: "probe",
      });
      fireEvent.click(p.view.getByRole("button", { name: "Cancel" }));
      expect(p.frames("mask_error"), "the cancel names its request's turn").toEqual([
        {
          type: "mask_error",
          requestId: "mask-hull",
          code: "cancelled",
          message: "The user closed the mask editor",
          turnId: TURN,
        },
      ]);
      expect(
        p.root.stores.mask.getState().request,
        "a cancel that went out closes the editor",
      ).toBeNull();
    } finally {
      p.done();
      restoreCanvas();
    }
  });

  test("a mask or cancel the client does not send leaves the editor open", async () => {
    const restoreCanvas = stubCanvas();
    const p = await page();
    try {
      p.deliver(MASK_REQUEST);
      paint(p.view);
      fireEvent.click(p.view.getByRole("button", { name: "Use this area" }));
      expect(p.frames("mask_response"), "no mask went out").toEqual([]);
      expect(
        p.root.stores.mask.getState().request?.requestId,
        "the editor stays open after a refused mask",
      ).toBe(MASK_REQUEST.requestId);
      fireEvent.click(p.view.getByRole("button", { name: "Cancel" }));
      expect(p.frames("mask_error"), "no cancel went out").toEqual([]);
      expect(
        p.root.stores.mask.getState().request?.requestId,
        "the editor stays open after a refused cancel",
      ).toBe(MASK_REQUEST.requestId);
      expect(
        p.view.getByRole("button", { name: "Use this area" }),
        "the editor is still drawn",
      ).toBeTruthy();
    } finally {
      p.done();
      restoreCanvas();
    }
  });
});

describe("markup editor (#5421)", () => {
  test("closing the editor declines with the markup request's own turn, which the client has forgotten", async () => {
    const p = await page();
    try {
      p.deliver({ ...MARKUP_REQUEST, turnId: TURN });
      p.crowdOut();
      expectForgotten(p.root, {
        type: "markup_error",
        requestId: MARKUP_REQUEST.requestId,
        code: "cancelled",
        message: "probe",
      });
      const close = await p.view.findByRole("button", { name: "Close" });
      await act(async () => {
        fireEvent.click(close);
      });
      expect(
        p.frames("markup_error").map((f) => f.turnId),
        "the decline names its request's turn",
      ).toEqual([TURN]);
      expect(
        p.root.stores.markup.getState().request,
        "a decline that went out closes the editor",
      ).toBeNull();
    } finally {
      p.done();
    }
  });

  test("a decline the client does not send leaves the editor open", async () => {
    const p = await page();
    try {
      p.deliver(MARKUP_REQUEST);
      const close = await p.view.findByRole("button", { name: "Close" });
      await act(async () => {
        fireEvent.click(close);
      });
      expect(p.frames("markup_error"), "no decline went out").toEqual([]);
      expect(p.root.stores.markup.getState().request?.requestId, "the editor stays open").toBe(
        MARKUP_REQUEST.requestId,
      );
    } finally {
      p.done();
    }
  });
});

describe("location (#5421)", () => {
  test("the position and the error name the location request's own turn, which the client has forgotten", async () => {
    const p = await page();
    try {
      p.deliver({ type: "location_request", requestId: "loc-found", turnId: TURN });
      p.deliver({ type: "location_request", requestId: "loc-denied", turnId: TURN });
      const [found, denied] = p.geolocation.calls;
      p.crowdOut();
      expectForgotten(p.root, {
        type: "location_error",
        requestId: "loc-found",
        code: 0,
        message: "probe",
      });
      act(() => {
        found!.success(POSITION);
        denied!.failure!({
          code: 1,
          message: "User denied Geolocation",
        } as GeolocationPositionError);
      });
      expect(
        p.frames("location_response").map((f) => [f.requestId, f.turnId]),
        "the position names its request's turn",
      ).toEqual([["loc-found", TURN]]);
      expect(
        p.frames("location_error").map((f) => [f.requestId, f.turnId]),
        "the error names its request's turn",
      ).toEqual([["loc-denied", TURN]]);
    } finally {
      p.done();
    }
  });

  test("the answer reports whether it went out", async () => {
    const geolocation = holdGeolocation();
    const sockets: PageSocket[] = [];
    const lease = createSocketLease({
      url: () => "ws://127.0.0.1/ws",
      disposed: () => false,
      active: () => true,
      noteSocketCreated: () => {},
      onMessage: () => {},
      onStatusChange: () => {},
      onClose: () => {},
      onProtocolError: () => {},
      createClient: (options) =>
        new BrainUiClient({
          ...options,
          socketFactory: () => {
            const socket = new PageSocket();
            sockets.push(socket);
            return socket as unknown as WebSocket;
          },
        }),
    });
    const release = lease.acquire(() => lease.close());
    try {
      const socket = sockets.at(-1)!;
      socket.open();
      socket.deliver(ECHO_HOST_HELLO);
      const ask = (request: ServerLocationRequest) => {
        socket.deliver(request);
        const answered = answerLocationRequest(
          request,
          lease.pinned(() => true),
        );
        geolocation.calls.at(-1)!.success(POSITION);
        return answered;
      };
      const replies = () =>
        socket.sent
          .map((raw) => JSON.parse(raw) as Frame)
          .filter((f) => f.type === "location_response");

      expect(
        await ask({ type: "location_request", requestId: "loc-bound", turnId: TURN }),
        "an answer that went out reports it",
      ).toBe(true);
      expect(replies().map((f) => f.requestId)).toEqual(["loc-bound"]);
      // A request that named no turn: the client does not send its answer.
      expect(
        await ask({ type: "location_request", requestId: "loc-unbound" }),
        "an answer the client refused reports it",
      ).toBe(false);
      expect(
        replies().map((f) => f.requestId),
        "nothing more went out",
      ).toEqual(["loc-bound"]);

      // An answer that arrives after its socket was replaced is dropped.
      const late = answerLocationRequest(
        { type: "location_request", requestId: "loc-late", turnId: TURN },
        lease.pinned(() => true),
      );
      lease.close();
      geolocation.calls.at(-1)!.success(POSITION);
      expect(await late, "an answer the pinned channel dropped reports it").toBe(false);
    } finally {
      release();
      lease.close();
      geolocation.restore();
    }
  });
});
