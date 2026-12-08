/** Concrete Settings publication DTOs; the host remains the authority. */
import { TrustedSourcesSchema } from "@schlessera/brain-ui-sdk/schemas";

export type TrustSelector =
  | { kind: "web_origin"; scheme: "http" | "https"; host: string; port: number }
  | { kind: "tunnel_authority"; host: string; port: number }
  | {
      kind: "github_repository";
      host: "github.com";
      owner: string;
      repository: string;
      repositoryId: string;
    }
  | { kind: "github_owner"; host: "github.com"; owner: string; ownerId: string };
export interface TrustRule {
  id: string;
  label: string;
  selector: TrustSelector;
  incomingContent: boolean;
  recipientWhileRestricted: boolean;
}
export interface TrustPolicy {
  revision: string;
  policyHash: string | null;
  error: string | null;
  rules: TrustRule[];
}
export interface TrustCapabilities {
  originRules: boolean;
  repositoryRules: boolean;
  recipientRules: boolean;
  repositoryIdentity: boolean;
  readOnlyReason: string | null;
}
export interface TrustSettingsRead extends TrustPolicy {
  origins: TrustRule[];
  repositories: TrustRule[];
  capabilities: TrustCapabilities;
  mutationAllowed?: boolean;
  instances?: Record<string, string>;
}
export type TrustChange =
  | { action: "create" | "edit"; rule: TrustRule }
  | { action: "remove"; ruleId: string };
export interface TrustOperation {
  receipt: {
    requestId: string;
    stage: "prepared" | "file_published" | "committed" | "partial" | "unknown" | "refused";
    publication: "not_published" | "proved" | "unknown";
    currentRule: "present" | "removed" | "changed" | "unknown";
    enforcement: "enforced" | "unavailable";
    reason: string | null;
  };
  review: {
    reviewId: string;
    reviewedBytesHash: string;
    base: string | null;
    proposed: string;
    diff: string;
    expiresAt: number;
    expired?: boolean;
    includesFutureRepositories: boolean;
  };
  policy: TrustPolicy;
  capabilities: TrustCapabilities;
}
export function trustTarget(selector: TrustSelector): string {
  switch (selector.kind) {
    case "web_origin":
      return `${selector.scheme}://${selector.host}:${selector.port}`;
    case "tunnel_authority":
      return `${selector.host}:${selector.port} · opaque tunnel`;
    case "github_repository":
      return `github.com/${selector.owner}/${selector.repository} · repository ID ${selector.repositoryId}`;
    case "github_owner":
      return `github.com/${selector.owner} · owner ID ${selector.ownerId} · includes future repositories`;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTrustRuleList(value: unknown, bucket?: "origin" | "repository"): TrustRule[] {
  if (!Array.isArray(value)) throw new Error("Malformed trust rule list");
  for (const item of value) {
    if (
      !isPlainRecord(item) ||
      typeof item.incomingContent !== "boolean" ||
      typeof item.recipientWhileRestricted !== "boolean"
    ) {
      throw new Error("Malformed trust rule entry");
    }
  }
  const parsed = TrustedSourcesSchema.parse(value);
  if (bucket === "origin" && parsed.some((rule) => rule.selector.kind.startsWith("github_"))) {
    throw new Error("Unexpected repository rule in origins list");
  }
  if (bucket === "repository" && parsed.some((rule) => !rule.selector.kind.startsWith("github_"))) {
    throw new Error("Unexpected origin rule in repositories list");
  }
  return parsed;
}

function sameRuleSet(actual: TrustRule[], expected: TrustRule[]): boolean {
  if (actual.length !== expected.length) return false;
  const byId = new Map(expected.map((rule) => [rule.id, JSON.stringify(rule)]));
  return actual.every((rule) => byId.get(rule.id) === JSON.stringify(rule));
}

function normalizeInstances(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** Validate wire trust-settings reads before rendering or authorizing edits. */
export function parseTrustSettingsRead(raw: unknown): TrustSettingsRead {
  if (!isPlainRecord(raw)) throw new Error("Malformed trust settings read");
  if (typeof raw.revision !== "string") throw new Error("Malformed trust settings revision");
  if (raw.policyHash !== null && typeof raw.policyHash !== "string") {
    throw new Error("Malformed trust settings policyHash");
  }
  if (raw.error !== null && typeof raw.error !== "string") {
    throw new Error("Malformed trust settings error");
  }
  const rules = parseTrustRuleList(raw.rules);
  const origins = parseTrustRuleList(raw.origins, "origin");
  const repositories = parseTrustRuleList(raw.repositories, "repository");
  const expectedOrigins = rules.filter((rule) => !rule.selector.kind.startsWith("github_"));
  const expectedRepositories = rules.filter((rule) => rule.selector.kind.startsWith("github_"));
  if (!sameRuleSet(origins, expectedOrigins) || !sameRuleSet(repositories, expectedRepositories)) {
    throw new Error("Inconsistent trust settings rule lists");
  }
  // Mixed-version hosts may omit enforcement advertisements; only true supports a capability.
  const rawCapabilities = isPlainRecord(raw.capabilities) ? raw.capabilities : undefined;
  const capabilities: TrustCapabilities = {
    originRules: rawCapabilities?.originRules === true,
    recipientRules: rawCapabilities?.recipientRules === true,
    repositoryRules: rawCapabilities?.repositoryRules === true,
    repositoryIdentity: rawCapabilities?.repositoryIdentity === true,
    readOnlyReason:
      typeof rawCapabilities?.readOnlyReason === "string" ? rawCapabilities.readOnlyReason : null,
  };
  const instances = normalizeInstances(raw.instances);
  return {
    revision: raw.revision,
    policyHash: raw.policyHash,
    error: raw.error,
    rules,
    origins,
    repositories,
    capabilities,
    ...(raw.mutationAllowed !== undefined ? { mutationAllowed: raw.mutationAllowed === true } : {}),
    ...(instances !== undefined ? { instances } : {}),
  };
}
