import { expect, test } from "bun:test";
import { APIFY_MAX_RUN_USD as policyBound } from "@schlessera/brain-common/internal/governance-policy";
import { APIFY_MAX_RUN_USD as catalogBound } from "../src/catalog.js";

// The governance policy (brain-common) and the operation catalog (this
// package) each state the largest run cap, because the browser-safe catalog
// cannot import the Node-bound policy module. A grant the policy admits must
// never be refused by the operation schema, or the reverse.
test("the catalog and the governance policy state the same run cap", () => {
  expect(catalogBound).toBe(policyBound);
  expect(catalogBound).toBe(1_000_000);
});
