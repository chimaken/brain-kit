import type { BillingMode, OutputSpeed, PricingRoute } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendRegistry } from "../../agent/backend.js";

/** A run's billing, and for a fast session's run its speed, which selects its fast rates (#4310). */
export type RunBilling = (Omit<NonNullable<Awaited<ReturnType<typeof resolveRunBilling>>>, "profileId"> & { profileId?: string; outputSpeed?: "fast" }) | undefined;

/**
 * Profile identity + billing mode for a turn's root span. When the slot has no
 * resolved profile id (a resumed session whose pin was dropped), the backend's
 * default profile stands in: its own first roster entry, which the preferred
 * default never reorders (#5550). A turn then names that profile to the
 * backend, so THAT profile's identity and billing are recorded and run, not
 * the dead pin's. Hidden profiles are included: a session pinned to a profile
 * the user later hid still runs on it and must classify as it. Never throws:
 * an unreadable roster, or a registry without `runProfile` for a dropped pin,
 * records no billing attrs, and the rollup leaves billing unknown rather than
 * inferring it from server credentials.
 */
export async function resolveRunBilling(
  registry: BackendRegistry,
  backendId: string,
  profileId: string | undefined
): Promise<
  { profileId: string; model?: string; billingMode?: BillingMode; pricingRoute?: PricingRoute } | undefined
> {
  try {
    const providers = await registry.listAllProviders({ includeHidden: true });
    const id = profileId ?? (await registry.runProfile?.(backendId, undefined))?.id;
    const resolved = id === undefined ? undefined : providers.find((provider) => provider.id === id);
    if (!resolved) return undefined;
    return {
      profileId: resolved.id,
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(resolved.billingMode ? { billingMode: resolved.billingMode } : {}),
      ...(resolved.pricingRoute ? { pricingRoute: resolved.pricingRoute } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The backend's own billing class for the profile a turn runs (#5550): what
 * separates a subscription from an API key in its Google training recipient.
 * Never the owner's override, which only prices runs. Never throws: undefined
 * when it cannot be read, and the recipient's billing is then unknown.
 */
export async function resolveAccountBilling(registry: BackendRegistry, backendId: string, profileId: string | undefined): Promise<BillingMode | undefined> {
  if (profileId === undefined) return undefined;
  try { return (await registry.runProfile?.(backendId, profileId))?.accountBilling; }
  catch { return undefined; }
}

/**
 * A fast session's runs are real spend at the fast rate on every billing mode
 * (#4310): fast output on a subscription draws usage beyond the plan, so it
 * is never priced as covered. Its usage is priced at the fast rate
 * (`pricing/fast-output.ts`), never a standard one; the effective cost
 * follows it instead of reading zero.
 */
export function outputSpeedBilling(billing: RunBilling, speed: OutputSpeed | null | undefined): RunBilling {
  // Even when the roster could not be read (billing unknown), a fast turn
  // still runs fast: its speed and paid billing are known (#4310, round 3 F7).
  return speed === "fast" ? { ...billing, billingMode: "api", outputSpeed: "fast" } : billing;
}
