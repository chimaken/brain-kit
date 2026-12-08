import type {
  BackendModule,
  BackendProfileError,
  BackendProfileParseResult,
  BackendProfileSchemaContext,
  ProviderInfo,
} from "@schlessera/brain-ui-sdk/server";
import { defineBackendModule } from "@schlessera/brain-ui-sdk/server";
import { isThinkingLevel, THINKING_LEVELS } from "@schlessera/brain-ui-sdk/protocol";

import { hasStoredCredential } from "./auth.js";
import { createPiBackend } from "./backend.js";
import type { PiProfile } from "./backend-options.js";
import { assertPiSdks } from "./version-requirements.js";
import {
  blockingPiConfiguration,
  describePiExtensionFindings,
  gateUnsupportedConfiguration,
  inspectPiExtensions,
  PI_EXTENSIONS_ENV,
  unsupportedConfigurationMessage,
} from "./extension-inspection.js";

/** The host's `BRAIN_UI_PI_EXTENSIONS` choice, parsed into agent config (#3658). */
function discoversExtensions(config: Readonly<Record<string, unknown>>): boolean {
  return config.piExtensions === "discover";
}

const PROFILE_SOURCE = "BRAIN_UI_PI_PROFILES";
const CLAUDE_PROFILE_SOURCE = "BRAIN_UI_CLAUDE_PROFILES";
const CREDENTIAL_MEMO_MS = 5_000;

function failure(error: BackendProfileError): BackendProfileParseResult {
  return { ok: false, errors: [error] };
}

function parseProfiles(
  raw: string | null,
  context: BackendProfileSchemaContext,
): BackendProfileParseResult {
  if (!raw) return { ok: true, profiles: [] };
  let inputs: unknown;
  try {
    inputs = JSON.parse(raw);
  } catch (error) {
    return failure({
      code: "invalid_json",
      message: `${PROFILE_SOURCE} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
  if (!Array.isArray(inputs)) {
    return failure({
      code: "invalid_shape",
      message: `${PROFILE_SOURCE} must be a JSON array.`,
    });
  }

  const occupied = new Map(context.occupiedProfiles.map((profile) => [profile.id, profile.source]));
  const inactiveClaudeRaw = context.inactiveRosters?.find(
    (roster) => roster.backendId === "claude",
  )?.raw;
  if (inactiveClaudeRaw) {
    try {
      const inactiveClaudeProfiles = JSON.parse(inactiveClaudeRaw);
      if (Array.isArray(inactiveClaudeProfiles)) {
        for (const profile of inactiveClaudeProfiles) {
          if (profile && typeof profile.id === "string") {
            occupied.set(profile.id, CLAUDE_PROFILE_SOURCE);
          }
        }
      }
    } catch {
      // An inactive backend's malformed roster must not prevent the active backend booting.
    }
  }
  const seen = new Set<string>();
  for (const input of inputs as PiProfile[]) {
    if (!input || typeof input !== "object") {
      return failure({
        code: "invalid_entry",
        message: `Each ${PROFILE_SOURCE} entry must be an object.`,
      });
    }
    for (const field of ["id", "label", "vendor", "model"] as const) {
      if (typeof input[field] !== "string" || input[field].length === 0) {
        return failure({
          code: "invalid_entry",
          profileId: typeof input.id === "string" ? input.id : undefined,
          message: `Each ${PROFILE_SOURCE} entry needs a non-empty string ${field}.`,
        });
      }
    }
    if (input.id === "default" || /^claude(-|$)/.test(input.id)) {
      return failure({
        code: "reserved_id",
        profileId: input.id,
        message:
          `${PROFILE_SOURCE} id "${input.id}" is reserved for the Claude ` +
          "roster (built-in default and discovered claude-* aliases).",
      });
    }
    const occupiedSource = occupied.get(input.id);
    if (occupiedSource) {
      return failure({
        code: "duplicate_id",
        profileId: input.id,
        message: `${PROFILE_SOURCE} id "${input.id}" collides with a ` + `${occupiedSource} entry.`,
      });
    }
    if (seen.has(input.id)) {
      return failure({
        code: "duplicate_id",
        profileId: input.id,
        message: `Duplicate profile id in ${PROFILE_SOURCE}: "${input.id}".`,
      });
    }
    seen.add(input.id);
    if (input.thinkingLevel !== undefined && !isThinkingLevel(input.thinkingLevel)) {
      return failure({
        code: "invalid_entry",
        profileId: input.id,
        message:
          `${PROFILE_SOURCE} entry "${input.id}" has invalid thinkingLevel ` +
          `"${input.thinkingLevel}" (expected one of ${THINKING_LEVELS.join(", ")}).`,
      });
    }
  }
  return { ok: true, profiles: inputs as PiProfile[] };
}

/**
 * pi provider ids that are the model vendor's OWN API, so a run on them is
 * billed at the vendor's list price — the "direct" pricing catalog.
 *
 * Deliberately an allowlist. pi also ships aggregators (`openrouter`,
 * `vercel-ai-gateway`, `opencode`) and inference hosts that serve other
 * vendors' open-weight models at their own prices (`groq`, `cerebras`,
 * `together`, `fireworks`, `baseten`, `huggingface`, …). For those, neither
 * pricing catalog describes what the run actually cost, so they get no route
 * and fall back to id-alone pricing rather than a confident wrong number.
 */
const FIRST_PARTY_PI_PROVIDERS: ReadonlySet<string> = new Set([
  "anthropic",
  "deepseek",
  "google",
  "mistral",
  "openai",
  "openai-codex",
  "xai",
  "zai",
]);

export const backendModule: BackendModule = defineBackendModule({
  id: "pi",
  async probeRuntime(context) {
    const sdk = assertPiSdks(context.versionRequirements, "startup probe");
    // Disclose, never refuse boot (#3658): other backends stay usable. The
    // inspection reads settings and directories; no extension code runs.
    const discover = discoversExtensions(context.config);
    const mode = discover ? "discover" : "curated";
    const inspection = await inspectPiExtensions(context.brainPath);
    const blocking = blockingPiConfiguration(inspection, discover);
    if (blocking)
      context.log?.(
        "warn",
        `pi profiles are unavailable: ${unsupportedConfigurationMessage(blocking, discover)}`,
        { "pi.extensions": mode },
      );
    const inactive =
      !discover && inspection.ok ? inspection.findings.filter((finding) => !finding.missing) : [];
    if (inactive.length > 0) {
      context.log?.(
        "warn",
        `pi extensions are installed but inactive; turns use the curated tools: ${describePiExtensionFindings({ ok: true, findings: inactive })}. ` +
          `Managed input-safety collection does not support loaded Pi extensions (${PI_EXTENSIONS_ENV}=curated).`,
        { "pi.extensions": mode },
      );
    }
    return { sdk };
  },
  profileSchema: {
    source: PROFILE_SOURCE,
    parse(raw, context) {
      return parseProfiles(raw, context);
    },
  },
  settingsHooks: {
    hiddenModelIds: true,
    defaultModelId: true,
    thinkingOverrides: true,
    billingOverrides: true,
  },
  resolveFromEnv(context) {
    try {
      const profiles = context.profiles as PiProfile[];
      const withOverrides = (): PiProfile[] => {
        const overrides = context.settings.getThinkingOverrides?.() ?? {};
        return profiles.map((profile) => {
          const override = overrides[profile.id];
          return isThinkingLevel(override) ? { ...profile, thinkingLevel: override } : profile;
        });
      };
      const turnTempBytes =
        typeof context.config.turnTempBytes === "number" ? context.config.turnTempBytes : undefined;
      const turnTempBudgetBytes =
        typeof context.config.turnTempBudgetBytes === "number"
          ? context.config.turnTempBudgetBytes
          : undefined;
      const piBackend = createPiBackend({
        exec: context.exec,
        ...(context.maintenance ? { maintenance: context.maintenance } : {}),
        brainPath: context.brainPath,
        loadExtensions: discoversExtensions(context.config),
        turnTemp: {
          ...(turnTempBytes !== undefined ? { allowanceBytes: turnTempBytes } : {}),
          ...(turnTempBudgetBytes !== undefined ? { budgetBytes: turnTempBudgetBytes } : {}),
        },
        ...(context.versionRequirements
          ? { versionRequirements: context.versionRequirements }
          : {}),
        ...(profiles.length > 0 ? { profiles: withOverrides } : {}),
        ...(context.confirmBashPatterns !== null
          ? { confirmBashPatterns: context.confirmBashPatterns }
          : {}),
        ...(context.log ? { log: context.log } : {}),
      });
      // Every hosted Pi turn passes the configuration gate (#3658).
      const backend = gateUnsupportedConfiguration(
        piBackend,
        context.brainPath,
        discoversExtensions(context.config),
      );
      let credentialCache: { at: number; value: boolean } | null = null;
      const hasCredential = (): boolean => {
        if (credentialCache && Date.now() - credentialCache.at < CREDENTIAL_MEMO_MS) {
          return credentialCache.value;
        }
        let value = false;
        try {
          value = hasStoredCredential("openai-codex");
        } catch {
          value = false;
        }
        credentialCache = { at: Date.now(), value };
        return value;
      };
      return {
        ok: true,
        value: {
          backend,
          classifyBilling(profile: ProviderInfo) {
            return profile.vendor === "openai-codex" ? "subscription" : "api";
          },
          classifyRoute(profile: ProviderInfo) {
            // A pi profile's vendor IS its provider id — the endpoint the
            // request goes to — so it names the route, but only for the
            // providers we can actually place. Anything not listed (another
            // aggregator, an inference host serving someone else's weights, a
            // provider added to pi's catalog after this line was written)
            // resolves by model id, which is what every run did before routes
            // existed. Guessing "direct" instead would make a vendor list
            // price authoritative for a run that was never billed at it.
            if (profile.vendor === undefined) return undefined;
            if (profile.vendor === "openrouter") return "openrouter";
            return FIRST_PARTY_PI_PROVIDERS.has(profile.vendor) ? "direct" : undefined;
          },
          preferredProfile: {
            matches(profile: ProviderInfo) {
              return profile.vendor === "openai-codex";
            },
            hasCredential,
          },
        },
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  },
});
