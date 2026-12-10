/**
 * The package's single configuration chokepoint.
 *
 * `ui-server` resolves its configuration once, at the edge, in `createApp()`,
 * and nothing deeper in that package touches the ambient environment. This is
 * the browser-side mirror of that rule: the deployment shell calls
 * `configureBrainUi()` once at boot, before the first render, and every module
 * below reads the resolved values instead of reaching for build-tool globals.
 *
 * The rule exists because a library that reads `import.meta.env` pins its
 * consumers to one bundler. `VITE_BACKEND_URL` used to be read here at module
 * load, so a webpack or Next.js consumer had no way to point the client at a
 * split-topology backend at all, and no way to discover that from the types.
 * `scripts/checks/check-env-access.ts` now refuses `import.meta.env` anywhere in a
 * package's `src`, so the loophole cannot reopen.
 *
 * `createBrainUiConfig` makes independent configurations for UI roots. The
 * existing `uiConfig` remains the application's default until root migration
 * is complete. Runtime plugin-style reconfiguration is unsupported.
 */
export interface BrainUiConfig {
  /** Product name shown on the login screen and connection status. */
  appName: string;
  /** Name the assistant speaks as in the transcript. */
  assistantName: string;
  /** Default title for shared artifacts (share cards, rendered PNG/PDF). */
  shareTitle: string;
  /** Composer placeholder. */
  composerPlaceholder: string;
  /**
   * Origin of the API/WebSocket backend, for a SPLIT topology (client and
   * backend on different origins, e.g. a public frontend reaching its backend
   * over a VPN). Empty — the default — means SAME-ORIGIN: API calls go to
   * `/api` and the WebSocket derives its host from `window.location`.
   *
   * The shell resolves this however it likes (a Vite `VITE_*` define, a
   * `<meta>` tag, a runtime fetch) and passes the result in. A trailing slash
   * is stripped.
   */
  backendUrl: string;
  /**
   * Install the `window.__chatStore` / `window.__graphStore` debug handles,
   * which let browser automation inject fixture messages without a live agent
   * session. The shell decides what "development" means — this package must
   * not infer it from a bundler's DEV flag.
   */
  devTools: boolean;
  /**
   * URL of pdf.js's worker script, `pdfjs-dist/legacy/build/pdf.worker.min.mjs`
   * from the same pdf.js version this package depends on. The file viewer
   * parses PDFs in that worker. Empty — the default — or a URL that does not
   * start a matching worker parses them on the main thread, which still works
   * but can stall the page on a heavy document. A library cannot name the
   * URL itself, because only the shell's bundler knows where the asset ends up.
   */
  pdfWorkerUrl: string;
  /** Application revision baked into the loaded bundle by the shell. Never fetched from the server. */
  sourceCommit: string;
}

const DEFAULT_CONFIG: Readonly<BrainUiConfig> = {
  appName: "Brain UI",
  assistantName: "Brain",
  shareTitle: "Shared from Brain",
  composerPlaceholder: "Ask your brain anything...",
  backendUrl: "",
  devTools: false,
  pdfWorkerUrl: "",
  sourceCommit: "",
};

/** Fresh values for one UI root; never reads or mutates the default instance. */
export function createBrainUiConfig(overrides: Partial<BrainUiConfig> = {}): BrainUiConfig {
  const config = { ...DEFAULT_CONFIG };
  applyConfig(config, overrides);
  return config;
}

function applyConfig(config: BrainUiConfig, overrides: Partial<BrainUiConfig>): void {
  Object.assign(config, overrides);
  if (typeof overrides.backendUrl === "string") {
    config.backendUrl = overrides.backendUrl.replace(/\/$/, "");
  }
}

export const uiConfig = createBrainUiConfig();

/**
 * Dev-handle installers, registered at module scope by the stores that own a
 * handle. They cannot read `uiConfig.devTools` themselves: ES imports are
 * hoisted, so a store's module body runs BEFORE the shell's
 * `configureBrainUi()` call. Registering instead of reading lets the flag
 * arrive late and still take effect.
 */
const devHandleInstallers: Array<() => void> = [];
let devHandlesInstalled = false;

function installDevHandles(): void {
  if (devHandlesInstalled) return;
  devHandlesInstalled = true;
  for (const install of devHandleInstallers) install();
}

/** Register a debug handle to install if (and when) `devTools` is turned on. */
export function registerDevHandle(install: () => void): void {
  devHandleInstallers.push(install);
  if (uiConfig.devTools) install();
}

export function configureBrainUi(overrides: Partial<BrainUiConfig>): void {
  applyConfig(uiConfig, overrides);
  if (uiConfig.devTools) installDevHandles();
}
