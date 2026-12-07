import { describe, expect, test } from "bun:test";
import { buildSystemPromptAppend } from "../src/server/index.js";
import {
  WEB_SEARCH_PROVIDERS,
  WEB_TOOL_UNAVAILABLE_FEATURES,
  hasWebSearchCredential,
  webSearchKeySource,
  readWebSearchOverride,
  readWebSearchRouting,
  resolveWebSearchConfigPath,
  webSearchBrief,
  webSearchProvider,
} from "../src/server/web-search.js";

describe("web-search config path", () => {
  test("mirrors the extension's own precedence", () => {
    expect(resolveWebSearchConfigPath({ PI_CODING_AGENT_DIR: "/x/agent" })).toBe(
      "/x/agent/web-search.json",
    );
    expect(resolveWebSearchConfigPath({ XDG_CONFIG_HOME: "/x/cfg" })).toBe(
      "/x/cfg/pi/web-search.json",
    );
    expect(resolveWebSearchConfigPath({ HOME: "/home/u" })).toBe("/home/u/.pi/web-search.json");
  });

  test("is NOT pi's agent dir", () => {
    // pi resolves its agent dir to ~/.pi/agent, one level deeper. Reading the
    // config from there finds nothing and would report no providers at all.
    expect(resolveWebSearchConfigPath({ HOME: "/home/u" })).not.toContain("/.pi/agent/");
  });
});

describe("provider catalog", () => {
  test("free providers sort ahead of paid ones", () => {
    const ranks = WEB_SEARCH_PROVIDERS.map((p) => p.costRank);
    expect(ranks.length, "the provider catalogue is populated").toBeGreaterThan(0);
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks);
    const firstPaid = WEB_SEARCH_PROVIDERS.findIndex((p) => !p.keyless);
    expect(firstPaid, "free providers precede at least one paid provider").toBeGreaterThan(0);
    expect(WEB_SEARCH_PROVIDERS.slice(0, firstPaid).filter((p) => !p.keyless)).toEqual([]);
  });

  test("every paid provider is reachable by key or environment", () => {
    const paid = WEB_SEARCH_PROVIDERS.filter((p) => !p.keyless);
    expect(paid.length, "paid providers reach the credential assertions").toBeGreaterThan(0);
    for (const p of paid) {
      expect(p.keyField).toBeTruthy();
      expect(p.envVar).toBeTruthy();
    }
  });

  test("ids are unique", () => {
    const ids = WEB_SEARCH_PROVIDERS.map((p) => p.id);
    expect(ids.length, "provider ids reach the uniqueness assertion").toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("credential detection", () => {
  const perplexity = webSearchProvider("perplexity")!;

  test("a keyless provider always has one", () => {
    expect(hasWebSearchCredential(webSearchProvider("exa")!, {}, {})).toBe(true);
  });

  test("finds a stored key", () => {
    expect(hasWebSearchCredential(perplexity, { perplexityApiKey: "k" }, {})).toBe(true);
    expect(hasWebSearchCredential(perplexity, { perplexityApiKey: "  " }, {})).toBe(false);
  });

  test("finds a key in the environment", () => {
    // The extension runs in this process, so its env is ours — checking only
    // the file would wrongly call an env-configured provider unusable.
    expect(hasWebSearchCredential(perplexity, {}, { PERPLEXITY_API_KEY: "k" })).toBe(true);
    expect(hasWebSearchCredential(perplexity, {}, { PERPLEXITY_API_KEY: "" })).toBe(false);
  });

  test("a credential command is not a credential: the host executor never runs one (#3686)", () => {
    expect(webSearchKeySource("!pass show perplexity", {})).toBe("command");
    expect(webSearchKeySource("  !op read x", {})).toBe("command");
    expect(
      hasWebSearchCredential(perplexity, { perplexityApiKey: "!pass show perplexity" }, {}),
      "WEB_CREDENTIAL_COMMAND_UNUSABLE",
    ).toBe(false);
    // The catalog's own environment variable still counts.
    expect(
      hasWebSearchCredential(
        perplexity,
        { perplexityApiKey: "!pass show perplexity" },
        { PERPLEXITY_API_KEY: "k" },
      ),
    ).toBe(true);
  });

  test("an environment reference counts only when that variable is set", () => {
    expect(webSearchKeySource("$PERPLEXITY_API_KEY", { PERPLEXITY_API_KEY: "k" })).toBe("env");
    expect(webSearchKeySource("${PERPLEXITY_API_KEY}", {})).toBe("missing");
    expect(hasWebSearchCredential(perplexity, { perplexityApiKey: "$ODYSSEUS_UNSET" }, {})).toBe(
      false,
    );
    expect(webSearchKeySource("$!literal", {}), "an escaped literal").toBe("literal");
  });
});

describe("the host web tools' unavailable features (#3686)", () => {
  test("name every deferred workflow and excluded credential mode once", () => {
    expect(WEB_TOOL_UNAVAILABLE_FEATURES.map((feature) => feature.id)).toEqual([
      "workflows",
      "answer-mode",
      "media",
      "github-clone",
      "commands",
      "browser-cookies",
      "credential-commands",
    ]);
    expect(
      WEB_TOOL_UNAVAILABLE_FEATURES.filter((feature) => feature.kind === "excluded").map(
        (feature) => feature.id,
      ),
    ).toEqual(["browser-cookies", "credential-commands"]);
  });

  test("the brief lists each of them only when the session has the web tools", () => {
    const withTools = buildSystemPromptAppend({ webTools: true });
    for (const feature of WEB_TOOL_UNAVAILABLE_FEATURES)
      expect(withTools, `WEB_BRIEF_NAMES_${feature.id}`).toContain(feature.label);
    expect(withTools).toContain("Web tools run on the host.");
    expect(buildSystemPromptAppend({})).not.toContain("Web tools run on the host.");
  });
});

describe("reading a config", () => {
  test("reads the chain, dropping ids outside the catalog", () => {
    expect(
      readWebSearchRouting({ searchRouting: { providers: ["exa", "nope", "brave"] } }),
    ).toEqual(["exa", "brave"]);
    expect(readWebSearchRouting({})).toEqual([]);
    expect(readWebSearchRouting({ searchRouting: "nonsense" })).toEqual([]);
  });

  test("spots a single-provider selection under either key", () => {
    expect(readWebSearchOverride({ provider: "brave" })).toBe("brave");
    expect(readWebSearchOverride({ searchProvider: "kagi" })).toBe("kagi");
    // "auto" is the extension's default, not an override.
    expect(readWebSearchOverride({ provider: "auto" })).toBeNull();
    expect(readWebSearchOverride({})).toBeNull();
    // An array selection is a parallel fan-out — still an override.
    expect(readWebSearchOverride({ provider: ["exa", "brave"] })).toBe("exa, brave");
  });
});

describe("the brief handed to the model", () => {
  test("lists the chain in order, marking what costs money", () => {
    const brief = webSearchBrief(
      { searchRouting: { providers: ["exa", "perplexity"] }, perplexityApiKey: "k" },
      { toolName: "web_search", env: {} },
    );
    expect(brief.providers.map((p) => p.id)).toEqual(["exa", "perplexity"]);
    expect(brief.providers[0]!.paid).toBe(false);
    expect(brief.providers[1]!.paid).toBe(true);
  });

  test("drops a provider with no credential", () => {
    // The extension would skip it at search time; naming it would send the
    // model after a provider that always errors.
    const brief = webSearchBrief(
      { searchRouting: { providers: ["exa", "perplexity"] } },
      { toolName: "web_search", env: {} },
    );
    expect(brief.providers.map((p) => p.id)).toEqual(["exa"]);
  });

  test("follows a single-provider override rather than the chain", () => {
    const brief = webSearchBrief(
      { provider: "brave", braveApiKey: "k", searchRouting: { providers: ["exa"] } },
      { toolName: "web_search", env: {} },
    );
    expect(brief.providers.map((p) => p.id)).toEqual(["brave"]);
  });
});

describe("buildSystemPromptAppend — web search", () => {
  test("says nothing when the backend has no configurable search", () => {
    const prompt = buildSystemPromptAppend({});
    expect(prompt).not.toContain("Web search");
  });

  test("names the enabled providers, the default, and the override argument", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: webSearchBrief(
        { searchRouting: { providers: ["exa", "perplexity"] }, perplexityApiKey: "k" },
        { toolName: "web_search", env: {} },
      ),
    });
    expect(prompt).toContain("`exa` (free)");
    expect(prompt).toContain("`perplexity` (paid)");
    expect(prompt).toContain("keeps searches on exa");
    expect(prompt).toContain('provider: "perplexity"');
    // The extension's own tool description names ~28 providers regardless of
    // config; the brief has to contradict it or the model will ask for one.
    expect(prompt).toContain("none of");
  });

  test("uses the tool's configured name", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: webSearchBrief(
        { searchRouting: { providers: ["exa"] } },
        { toolName: "search_the_web", env: {} },
      ),
    });
    expect(prompt).toContain("`search_the_web`");
    expect(prompt).not.toContain("`web_search`");
  });

  test("tells the model to choose when nothing is configured", () => {
    const prompt = buildSystemPromptAppend({
      webSearch: webSearchBrief({}, { toolName: "web_search", env: {} }),
    });
    expect(prompt).toContain("picks its own provider");
    expect(prompt).toContain("Omit the `provider` argument");
  });
});
