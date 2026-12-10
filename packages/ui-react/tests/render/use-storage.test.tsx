// Render regression test for nonnumeric custom size filter input in `useStorage` (#5729):
// `Number("abc") * 1_000_000` is `NaN`, so render-time scope comparison must use
// `Object.is` semantics rather than `!==` (which loops with `Too many re-renders`).
import { registerDom, unregisterDom } from "./dom.js";

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

import { useStorage } from "../../src/components/settings/storage/use-storage.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

beforeAll(registerDom);
afterAll(unregisterDom);

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});

test("entering nonnumeric text in the custom size filter settles without infinite re-renders", async () => {
  const root = createBrainUiRoot({
    storage: null,
    request: async () => new Response(null, { status: 404 }),
  });
  roots.push(root);

  function Probe() {
    const view = useStorage(root);
    return (
      <div>
        <button type="button" onClick={() => view.setFiltering(true)}>
          filter
        </button>
        <button type="button" onClick={() => view.setLarger("abc")}>
          set-nonnumeric
        </button>
        <output data-testid="state">
          {view.filtering ? "filtering" : "overview"}:{view.larger}:
          {view.validThreshold ? "valid" : "invalid"}:{view.loading ? "loading" : "idle"}:
          {view.files === null ? "no-files" : "has-files"}
        </output>
      </div>
    );
  }

  const rendered = render(<Probe />);
  await act(async () => {
    fireEvent.click(rendered.getByRole("button", { name: "filter" }));
    fireEvent.click(rendered.getByRole("button", { name: "set-nonnumeric" }));
  });

  expect(rendered.getByTestId("state").textContent).toBe("filtering:abc:invalid:idle:no-files");
});
