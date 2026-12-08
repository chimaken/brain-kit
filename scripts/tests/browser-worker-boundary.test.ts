import { expect, mock, test } from "bun:test";
import { installWorkerBoundary } from "../browser-worker-boundary";
test("caught Worker attempts remain failures and original descriptors restore completely", () => {
  let launched = false;
  class Worker {
    constructor(_url: string) {
      launched = true;
    }
  }
  const original = { value: Worker, writable: true, configurable: true, enumerable: false },
    target = {};
  Object.defineProperty(target, "Worker", original);
  const reportAttempt = mock();
  const boundary = installWorkerBoundary(target, reportAttempt);
  expect(() => boundary.assert("initial")).not.toThrow();
  try {
    new (target as { Worker: typeof Worker }).Worker("http://127.0.0.1/odysseus-worker.js");
  } catch {
    /* Product fallback may catch construction errors. */
  }
  expect(launched).toBe(false);
  expect(boundary.count()).toBe(1);
  expect(reportAttempt.mock.calls).toEqual([["http://127.0.0.1/odysseus-worker.js"]]);
  expect(() => boundary.assert("after cleanup")).toThrow(
    "Browser Worker attempt (after cleanup): http://127.0.0.1/odysseus-worker.js",
  );
  boundary.restore();
  expect(Object.getOwnPropertyDescriptor(target, "Worker")).toEqual(original);
});
test("descriptor replacement and hostile URL conversion cannot hide boundary failures", () => {
  const target = { Worker: class {} };
  const reportAttempt = mock();
  const boundary = installWorkerBoundary(target, reportAttempt);
  try {
    new (target as { Worker: new (url: unknown) => unknown }).Worker({
      toString() {
        throw new Error("coercion");
      },
    });
  } catch {
    /* the coercion throws by design; the boundary's count is what is asserted */
  }
  expect(boundary.count()).toBe(1);
  expect(reportAttempt.mock.calls).toEqual([["<unresolved URL>"]]);
  expect(() => boundary.assert("test")).toThrow("<unresolved URL>");
  target.Worker = class {};
  expect(() => boundary.assert("test")).toThrow("Browser Worker boundary changed");
  boundary.restore();
  expect(() => installWorkerBoundary({})).toThrow("Unsupported browser Worker descriptor");
});
test("nested Worker attempts report their own resources", () => {
  const target = { Worker: class {} as new (url: unknown) => unknown };
  const reportAttempt = mock();
  const boundary = installWorkerBoundary(target, reportAttempt);
  expect(
    () =>
      new target.Worker({
        toString() {
          expect(() => new target.Worker("odysseus-inner.js")).toThrow(
            "Selected browser proof forbids Worker resource loads",
          );
          return "odysseus-outer.js";
        },
      }),
  ).toThrow("Selected browser proof forbids Worker resource loads");
  expect(reportAttempt.mock.calls).toEqual([["odysseus-inner.js"], ["odysseus-outer.js"]]);
  expect(() => boundary.assert("after cleanup")).toThrow("odysseus-outer.js, odysseus-inner.js");
});
