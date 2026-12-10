import { isIP } from "node:net";

/** Normalize an egress host or IPv6 literal to the proxy's canonical form. */
export const canonicalEgressHost = (value: string) => {
  const normalized = value.toLowerCase().replace(/\.$/, "");
  const host =
    normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  return isIP(host) === 6 ? new URL(`http://[${host}]`).hostname.slice(1, -1) : host;
};
