// The DOM fixture of the load failure report tests (#5464) leaves React's act
// flag as it found it once it is unregistered: the whole property descriptor
// put back, or the property removed when there was none. It is imported only
// inside each test, after the test has set the flag up, so what the fixture
// finds is what the test planted, whichever file loaded it first.
import { afterAll, expect, test } from "bun:test";

const ACT_FLAG = "IS_REACT_ACT_ENVIRONMENT";
const scope = globalThis as Record<string, unknown>;
const before = Object.getOwnPropertyDescriptor(globalThis, ACT_FLAG);
const fixture = () => import("./load-failure-reports-dom.js");

afterAll(async () => {
  await (await fixture()).unregisterLoadReportsDom();
  if (before) Object.defineProperty(globalThis, ACT_FLAG, before);
  else delete scope[ACT_FLAG];
});

test("a flag that was there is put back with its whole descriptor, after two registrations", async () => {
  Object.defineProperty(globalThis, ACT_FLAG, {
    value: false,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  const planted = Object.getOwnPropertyDescriptor(globalThis, ACT_FLAG);
  const dom = await fixture();
  // A test file registers again after its import has: the second must not take the fixture's own flag as the original.
  dom.registerLoadReportsDom();
  dom.registerLoadReportsDom();
  expect(scope[ACT_FLAG], "DOM_FIXTURE_SETS_THE_FLAG").toBe(true);
  await dom.unregisterLoadReportsDom();
  expect(
    Object.getOwnPropertyDescriptor(globalThis, ACT_FLAG),
    "DOM_FIXTURE_PUTS_THE_FLAG_BACK",
  ).toEqual(planted);
});

test("a flag that was not there is removed, after two registrations", async () => {
  delete scope[ACT_FLAG];
  const dom = await fixture();
  dom.registerLoadReportsDom();
  dom.registerLoadReportsDom();
  expect(scope[ACT_FLAG], "DOM_FIXTURE_SETS_THE_FLAG").toBe(true);
  await dom.unregisterLoadReportsDom();
  expect(
    Object.getOwnPropertyDescriptor(globalThis, ACT_FLAG),
    "DOM_FIXTURE_REMOVES_THE_FLAG",
  ).toBeUndefined();
});
