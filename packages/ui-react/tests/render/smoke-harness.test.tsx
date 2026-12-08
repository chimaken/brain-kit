// Verify installSmokeHarness resets PageSocket.instances and restores replaced
// globals by full property descriptor (#5378).
import { registerDom, unregisterDom } from "./dom.js";
registerDom();

import { describe, expect, test } from "bun:test";
import { installSmokeHarness, PageSocket } from "./smoke-harness.js";

const initialFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
const initialWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const initialConfirm = Object.getOwnPropertyDescriptor(window, "confirm");
const initialDateNow = Object.getOwnPropertyDescriptor(Date, "now");

installSmokeHarness(unregisterDom);

describe("smoke harness afterEach teardown (#5378)", () => {
  // Both tests assert clean initial state and then leave behind created sockets
  // and Object.defineProperty-redefined globals, so whichever order they run in
  // (including --shuffle and --rerun-each) the following test proves teardown.
  for (const label of ["first", "second"] as const) {
    test(`${label} test starts with empty PageSocket.instances and restored global descriptors`, () => {
      expect(PageSocket.instances, "PageSocket.instances is reset before each test").toEqual([]);
      expect(
        Object.getOwnPropertyDescriptor(globalThis, "fetch"),
        "fetch descriptor restored",
      ).toEqual(initialFetch);
      expect(
        Object.getOwnPropertyDescriptor(globalThis, "WebSocket"),
        "WebSocket descriptor restored",
      ).toEqual(initialWebSocket);
      expect(
        Object.getOwnPropertyDescriptor(window, "confirm"),
        "window.confirm descriptor restored",
      ).toEqual(initialConfirm);
      expect(Object.getOwnPropertyDescriptor(Date, "now"), "Date.now descriptor restored").toEqual(
        initialDateNow,
      );

      const socket = new PageSocket(`ws://${label}.example/ws`);
      expect(PageSocket.instances).toEqual([socket]);

      Object.defineProperty(globalThis, "fetch", {
        value: async () => new Response("stub"),
        writable: false,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(globalThis, "WebSocket", {
        value: PageSocket,
        writable: false,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(window, "confirm", {
        value: () => true,
        writable: false,
        enumerable: false,
        configurable: true,
      });
      Object.defineProperty(Date, "now", {
        value: () => 42,
        writable: false,
        enumerable: false,
        configurable: true,
      });
    });
  }
});
