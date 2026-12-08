import { describe, expect, test } from "bun:test";
import { parseTrustSettingsRead, type TrustRule } from "../src/lib/trust-settings.js";

const originRule: TrustRule = {
  id: "ithaca",
  label: "Ithaca",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: { kind: "web_origin", scheme: "https", host: "example.org", port: 443 },
};

const repoRule: TrustRule = {
  id: "navigation",
  label: "Navigation",
  incomingContent: true,
  recipientWhileRestricted: false,
  selector: {
    kind: "github_repository",
    host: "github.com",
    owner: "odysseus",
    repository: "navigation",
    repositoryId: "12",
  },
};

function validRead(overrides: Record<string, unknown> = {}) {
  return {
    revision: "1",
    policyHash: "a".repeat(64),
    error: null,
    rules: [originRule, repoRule],
    origins: [originRule],
    repositories: [repoRule],
    instances: { [originRule.id]: "birth-1", [repoRule.id]: "birth-1" },
    mutationAllowed: true,
    capabilities: {
      originRules: true,
      recipientRules: true,
      repositoryRules: true,
      repositoryIdentity: true,
      readOnlyReason: null,
    },
    ...overrides,
  };
}

describe("parseTrustSettingsRead", () => {
  test("accepts valid empty and populated host reads and preserves optional fields", () => {
    const empty = parseTrustSettingsRead(
      validRead({
        revision: "0",
        policyHash: null,
        rules: [],
        origins: [],
        repositories: [],
        instances: undefined,
        mutationAllowed: undefined,
      }),
    );
    expect(empty.rules).toEqual([]);
    expect(empty.origins).toEqual([]);
    expect(empty.repositories).toEqual([]);
    expect(empty.mutationAllowed).toBeUndefined();
    expect(empty.instances).toBeUndefined();

    const populated = parseTrustSettingsRead(validRead());
    expect(populated.rules).toEqual([originRule, repoRule]);
    expect(populated.origins).toEqual([originRule]);
    expect(populated.repositories).toEqual([repoRule]);
    expect(populated.mutationAllowed).toBe(true);
    expect(populated.capabilities).toEqual({
      originRules: true,
      recipientRules: true,
      repositoryRules: true,
      repositoryIdentity: true,
      readOnlyReason: null,
    });
  });

  test("rejects missing, non-array, malformed, misclassified, or inconsistent trust list collections", () => {
    const malformedCases: Array<[string, unknown]> = [
      ["null payload", null],
      ["array payload", []],
      ["missing revision", validRead({ revision: undefined })],
      ["non-string policyHash", validRead({ policyHash: 123 })],
      ["non-string error", validRead({ error: { message: "bad" } })],
      ["missing rules", validRead({ rules: undefined })],
      ["missing origins", validRead({ origins: undefined })],
      ["missing repositories", validRead({ repositories: undefined })],
      ["null origins", validRead({ origins: null })],
      ["non-array rules", validRead({ rules: "[]" })],
      ["non-array origins", validRead({ origins: {} })],
      ["non-array repositories", validRead({ repositories: 1 })],
      [
        "malformed rule element (null selector)",
        validRead({
          rules: [
            {
              id: "bad",
              label: "Bad",
              selector: null,
              incomingContent: true,
              recipientWhileRestricted: false,
            },
          ],
          origins: [
            {
              id: "bad",
              label: "Bad",
              selector: null,
              incomingContent: true,
              recipientWhileRestricted: false,
            },
          ],
          repositories: [],
        }),
      ],
      [
        "rule omitting boolean flags",
        validRead({
          rules: [{ id: "ithaca", label: "Ithaca", selector: originRule.selector }],
          origins: [{ id: "ithaca", label: "Ithaca", selector: originRule.selector }],
          repositories: [],
        }),
      ],
      [
        "misclassified repository rule in origins",
        validRead({
          rules: [repoRule],
          origins: [repoRule],
          repositories: [],
        }),
      ],
      [
        "misclassified origin rule in repositories",
        validRead({
          rules: [originRule],
          origins: [],
          repositories: [originRule],
        }),
      ],
      [
        "inconsistent rules vs origins partition",
        validRead({
          rules: [originRule],
          origins: [],
          repositories: [],
        }),
      ],
    ];
    for (const [label, payload] of malformedCases) {
      expect(() => parseTrustSettingsRead(payload), label).toThrow();
    }
  });

  test("normalizes capability and mutation flags strictly with === true", () => {
    for (const truthy of ["false", "true", 1, {}, []]) {
      const parsed = parseTrustSettingsRead(
        validRead({
          mutationAllowed: truthy,
          capabilities: {
            originRules: truthy,
            recipientRules: truthy,
            repositoryRules: truthy,
            repositoryIdentity: truthy,
            readOnlyReason: 42,
          },
        }),
      );
      expect(parsed.mutationAllowed).toBe(false);
      expect(parsed.capabilities).toEqual({
        originRules: false,
        recipientRules: false,
        repositoryRules: false,
        repositoryIdentity: false,
        readOnlyReason: null,
      });
    }

    const absent = parseTrustSettingsRead(validRead({ capabilities: undefined }));
    expect(absent.capabilities).toEqual({
      originRules: false,
      recipientRules: false,
      repositoryRules: false,
      repositoryIdentity: false,
      readOnlyReason: null,
    });
  });
});
