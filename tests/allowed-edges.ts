/**
 * The internal dependency-edge table — the machine-readable statement of
 * which package may depend on which, and how.
 *
 * Two consumers: tests/dependency-edges.test.ts asserts the manifests match
 * it, and tests/release-manifest.test.ts asserts the build/publish package
 * orderings are topologically consistent with it. It lives in its own module
 * (not exported from a .test.ts file) so importing it never re-registers
 * another file's tests.
 *
 * Widening it is a deliberate decision with a review trail, not a
 * fix-the-test reflex — see the failure messages in dependency-edges.test.ts.
 */

export interface Edges {
  /** Internal packages this one may list in `dependencies` (hard, always installed). */
  dependencies: string[];
  /** Internal packages this one may list only as OPTIONAL `peerDependencies`. */
  optionalPeers: string[];
}

// Keyed by npm name; values are the edges the architecture allows.
export const ALLOWED_EDGES: Record<string, Edges> = {
  // #1396 (maintainer ruling 2026-10-09): one internal-only leaf holding the
  // env descriptor core and the cache-free frontmatter parser, replacing the
  // byte-identical copies each package carried, plus the worker write-area
  // rules core and the ui-sdk both state (#1693). It depends on no internal
  // package. #1744 also shares data-only governance parsing between core
  // and server, preserving the server’s optional core peer. #2493 adds the
  // Claude subscription billing guard and #2506 symlink-safe path
  // containment, each with its own issue. Further helpers still need theirs.
  "@schlessera/brain-common": { dependencies: [], optionalPeers: [] },
  // #5256 (maintainer Re-ruling 7, 2026-12-03): the Apify control plane left
  // brain-common for its own internal-only package. It reads the governance
  // policy through brain-common and depends on nothing else internal. Core
  // (the `brain apify` CLI and MCP tools), the hosted server (the bridge
  // tools, which must work without core) and the SDK's tool contracts (the
  // browser-safe operation catalog) each import it directly.
  "@schlessera/brain-apify": { dependencies: ["@schlessera/brain-common"], optionalPeers: [] },
  // core owns the render template (the CLI's `brain render` uses it); the
  // Puppeteer renderer is heavyweight and optional, so it may never be hard.
  // #3330 (maintainer ruling 2026-11-02): core depends on scrape, hard, so the
  // standalone CLI/MCP and the hosted server share one robots.txt checker for
  // robots-authorized Apify runs through core, the way the jobs and travel
  // modules share the polite scraping client. ui-server gets no scrape edge of
  // its own: it reaches the checker through its optional core peer and, with
  // core absent, keeps refusing robots-authorized runs. Scrape still never
  // depends on core (below), so the edge stays one way.
  // #3106: the `boat` compute built-in is an optional peer, imported lazily
  // through a non-literal specifier only when an instance names it, so Boat
  // transport never ships to an install that does not ask for it.
  "@schlessera/brain": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain-apify",
      "@schlessera/brain-render-template",
      "@schlessera/brain-geo",
      "@schlessera/brain-scrape",
    ],
    optionalPeers: ["@schlessera/brain-render-puppeteer", "@schlessera/brain-compute-boat"],
  },
  // #3106 (ruling 3 of docs/decisions/external-compute.md): Boat transport
  // and mapping only. It implements core's ComputeProvider seam with
  // type-only imports, so core is an optional peer (and a dev dependency for
  // the conformance suites), never a runtime import, and the two optional
  // peers form no runtime cycle.
  "@schlessera/brain-compute-boat": { dependencies: [], optionalPeers: ["@schlessera/brain"] },
  // #2094 approved client/static pack uses the public renderer seam and concrete UI helpers as optional peers.
  "@schlessera/brain-module-diagrams": {
    dependencies: ["@schlessera/brain"],
    optionalPeers: [
      "@schlessera/brain-ui-sdk",
      "@schlessera/brain-ui-react",
      "@schlessera/brain-ui-kit",
    ],
  },
  // Content modules extend core; concrete web imports also share scrape below.
  "@schlessera/brain-module-finance": { dependencies: ["@schlessera/brain"], optionalPeers: [] },
  "@schlessera/brain-module-images": {
    dependencies: ["@schlessera/brain-common", "@schlessera/brain"],
    optionalPeers: [],
  },
  // #1205's approved module-images pattern uses core's manifest, command
  // context and concrete Gemini completion implementation at runtime.
  // This opt-in module therefore requires core; the vendor SDK remains
  // core's optional peer rather than a new hard vendor dependency.
  "@schlessera/brain-module-video": { dependencies: ["@schlessera/brain"], optionalPeers: [] },
  // jobs fetches public boards through the polite scraping base.
  // `puppeteer-core` stays optional underneath it.
  "@schlessera/brain-module-jobs": {
    dependencies: ["@schlessera/brain", "@schlessera/brain-scrape"],
    optionalPeers: [],
  },
  "@schlessera/brain-module-speaking": { dependencies: ["@schlessera/brain"], optionalPeers: [] },
  // Approved route imports (#524/#568) fetch public geometry. Share the
  // existing robots/pacing/redirect client instead of a second scrape stack;
  // this concrete CLI job does not need the optional browser driver.
  "@schlessera/brain-module-travel": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain",
      "@schlessera/brain-scrape",
      "@schlessera/brain-geo",
    ],
    optionalPeers: [],
  },
  // #525 ownership B: geo is a concrete independent library; consumers depend one way.
  "@schlessera/brain-geo": { dependencies: [], optionalPeers: [] },
  // The template remains a dependency-free internal leaf.
  "@schlessera/brain-render-template": { dependencies: [], optionalPeers: [] },
  // #558 Option B: the concrete export policy belongs to the shared template;
  // Chrome also verifies its destination text in the final media/layout.
  "@schlessera/brain-render-puppeteer": {
    dependencies: ["@schlessera/brain-render-template"],
    optionalPeers: [],
  },
  // The SDK's `show_block` handler rejects a link block whose address the
  // link policy refuses, and it calls the same `classifyLink` the kit's card
  // re-exports, so the handler and the card that draws the link can never
  // disagree (maintainer ruling on schlessera/brain-kit#43, D48). #5254: it
  // imports the classifier from its leaf, `@schlessera/brain-render-template/links`,
  // not through the kit, so ui-sdk never depends on ui-kit (which dev-depends
  // on ui-sdk) and the workspace graph stays a DAG for `tsc -b`.
  // #1396: the worker-bootstrap env chokepoint reads through brain-common's
  // shared env core; only `./internal/env`, which loads no parser.
  "@schlessera/brain-ui-sdk": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain-apify",
      "@schlessera/brain-render-template",
      "@schlessera/brain-geo",
    ],
    optionalPeers: [],
  },
  // #5256 (maintainer Re-ruling 7 and the option A ruling on #5256): the
  // Linux worker runtime and the root-owned native storage service left the
  // SDK for their own package. It builds on the SDK (the wire protocol, the
  // backend seam types and the shared rules), so the SDK never depends back;
  // only the hosted server and the two backends depend on it.
  "@schlessera/brain-host-runtime": {
    dependencies: ["@schlessera/brain-common", "@schlessera/brain-ui-sdk"],
    optionalPeers: [],
  },
  // The scraping base is infrastructure, not a content domain: it knows
  // nothing about documents, taxonomy or the index, so it must NEVER depend on
  // core. An edge here would mean scraping logic had started reasoning about
  // what it was scraping, which is the consuming module's job.
  "@schlessera/brain-scrape": { dependencies: ["@schlessera/brain-common"], optionalPeers: [] },
  // #4325: both backends consume core; Claude imports its static MCP definitions.
  "@schlessera/brain-backend-claude": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain",
      "@schlessera/brain-ui-sdk",
      "@schlessera/brain-host-runtime",
    ],
    optionalPeers: [],
  },
  "@schlessera/brain-backend-pi": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain",
      "@schlessera/brain-ui-sdk",
      "@schlessera/brain-host-runtime",
    ],
    optionalPeers: [],
  },
  // #558 Option B shares the existing pure classifier through template/links,
  // with the old kit import re-exported. This leaf has no React, state or I/O;
  // the template never depends back on the kit (D46/D49).
  "@schlessera/brain-ui-kit": {
    dependencies: ["@schlessera/brain-render-template"],
    optionalPeers: [],
  },
  // ui-react renders the design kit's components (step 2, S5 onward): a hard
  // dependency, because the app's screens are assembled from them and its
  // stylesheet imports the kit's tokens. The kit never depends back.
  "@schlessera/brain-ui-react": {
    dependencies: ["@schlessera/brain-ui-kit", "@schlessera/brain-ui-sdk"],
    optionalPeers: [],
  },
  // ui-server drives whichever backend the deployment picks, so BOTH backends
  // are optional peers — a hard dependency on either would ship that agent SDK
  // to every install regardless of AGENT_BACKEND. The consumer (a deployment)
  // declares the backend it actually deploys.
  // #526 validates staged track originals itself through #525's shared geo
  // parser. This concrete intake is always installed, independent of optional
  // agent backends; a direct hard edge names that ownership without relying
  // on the SDK's transitive dependency or adding a second measurement stack.
  // #696 ruling A: core is an optional peer, resolved lazily for the graph
  // view and index-derived voice vocabulary only (`@schlessera/brain/queries`).
  // The edge is one way — core never imports the UI protocol — and a host
  // that uses neither feature does not install core.
  "@schlessera/brain-ui-server": {
    dependencies: [
      "@schlessera/brain-common",
      "@schlessera/brain-apify",
      "@schlessera/brain-render-template",
      "@schlessera/brain-ui-sdk",
      "@schlessera/brain-geo",
      "@schlessera/brain-host-runtime",
    ],
    optionalPeers: [
      "@schlessera/brain",
      "@schlessera/brain-backend-claude",
      "@schlessera/brain-backend-pi",
    ],
  },
};
