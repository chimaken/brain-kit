/** The provider credentials a turn worker keeps and withholds (#1666; #5256 moved it from the SDK's subprocess environment). */
import { WORKER_PROVIDER_CREDENTIAL_ENV } from "@schlessera/brain-ui-sdk/internal";

/**
 * The provider credentials a governed or strict turn worker launched with
 * `env` keeps (`keep`, as the backend declares them) and withholds (every
 * other set one). Empty values count as unset. The launcher applies this
 * plan, and the agent's note states it, from the same call.
 *
 * @experimental Backend toolkit (#5256); may change before 1.0.
 */
export function workerProviderCredentials(
  env: Readonly<Record<string, string | undefined>>,
  keep: readonly string[],
): { kept: string[]; withheld: string[] } {
  const set = WORKER_PROVIDER_CREDENTIAL_ENV.filter((name) => Boolean(env[name])).sort();
  return {
    kept: set.filter((name) => keep.includes(name)),
    withheld: set.filter((name) => !keep.includes(name)),
  };
}
