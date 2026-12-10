import type { BillingMode, OutputSpeed, PricingRoute } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendRegistry } from "../../agent/backend.js";

/** A run's billing, and for a fast session's run its speed, which selects its fast rates (#4310). */
export type RunBilling =
  | (Omit<NonNullable<Awaited<ReturnType<typeof resolveRunBilling>>>, "profileId"> & {
      profileId?: string;
      outputSpeed?: "fast";
    })
  | undefined;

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
 * inferring it from server credentials. The profile's class stands until the
 * turn's relay reports the class of what it sends ({@link relayPricedBilling},
 * #5574); an owner's override (`billingOverridden`) stands throughout. The
 * class and the flag come from one read of the owner's overrides
 * (`profileBilling`), so an overridden run's class is always the override it
 * records; a registry without it gives the listed class, never overridden.
 */
export async function resolveRunBilling(
  registry: BackendRegistry,
  backendId: string,
  profileId: string | undefined,
): Promise<
  | {
      profileId: string;
      model?: string;
      billingMode?: BillingMode;
      pricingRoute?: PricingRoute;
      /** The owner overrides the profile's billing (#5574): no relay report reprices it. */
      billingOverridden?: true;
    }
  | undefined
> {
  try {
    const providers = await registry.listAllProviders({ includeHidden: true });
    const id = profileId ?? (await registry.runProfile?.(backendId, undefined))?.id;
    const resolved =
      id === undefined ? undefined : providers.find((provider) => provider.id === id);
    if (!resolved) return undefined;
    // The class and whether the owner overrides it, from one read of the overrides (#5574 review F4): the listing's class may predate an override changed since.
    const billing: { billingMode?: BillingMode; overridden?: true } = registry.profileBilling
      ? ((await registry.profileBilling(resolved.id)) ?? {})
      : resolved.billingMode
        ? { billingMode: resolved.billingMode }
        : {};
    return {
      profileId: resolved.id,
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(billing.billingMode ? { billingMode: billing.billingMode } : {}),
      ...(resolved.pricingRoute ? { pricingRoute: resolved.pricingRoute } : {}),
      ...(billing.overridden ? { billingOverridden: true as const } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The billing a turn is priced by once its host inference relay has reported
 * (#5574): the class of the credential the relay sends, the same report its
 * Google training recipient is named from (#5550, #5573), not the class of
 * the profile the turn names. A resumed pi session runs its saved model on
 * that model's credential whatever profile its turn names, and an Anthropic
 * login in pi is a subscription though pi classes the profile as API. A
 * credential with no class, or two reports that disagree (`null`), leave the
 * run unclassified, priced as unknown. Unchanged until the relay reports
 * (`undefined`), for an owner's override, and for a fast run, which is
 * priced as API on every credential (#4310).
 */
export function relayPricedBilling(
  billing: RunBilling,
  reported: { billing: BillingMode | null } | null | undefined,
): RunBilling {
  if (reported === undefined || billing?.billingOverridden || billing?.outputSpeed === "fast")
    return billing;
  const priced: NonNullable<RunBilling> = { ...billing };
  delete priced.billingMode;
  if (reported?.billing) priced.billingMode = reported.billing;
  return priced;
}

/**
 * A fast session's runs are real spend at the fast rate on every billing mode
 * (#4310): fast output on a subscription draws usage beyond the plan, so it
 * is never priced as covered. Its usage is priced at the fast rate
 * (`pricing/fast-output.ts`), never a standard one; the effective cost
 * follows it instead of reading zero.
 */
export function outputSpeedBilling(
  billing: RunBilling,
  speed: OutputSpeed | null | undefined,
): RunBilling {
  // Even when the roster could not be read (billing unknown), a fast turn
  // still runs fast: its speed and paid billing are known (#4310, round 3 F7).
  return speed === "fast" ? { ...billing, billingMode: "api", outputSpeed: "fast" } : billing;
}
