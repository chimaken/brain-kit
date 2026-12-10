/** Owned, offline Odysseus fixtures shared by the standalone and CLI contract tests. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GOOGLE_GMAIL_WRITE_SCOPE,
  writeGoogleTokenFile,
  type GoogleTokenRecord,
} from "@schlessera/brain-common/internal/google-token";
import {
  createStandaloneGoogle,
  type StandaloneGoogleOptions,
} from "../../src/lib/google/standalone.ts";
export const GOOGLE_TEST_KEY = "ithaca-sealed-token-key-odysseus-2026";
export const GOOGLE_TEST_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "openid",
  "email",
];
/** What `connect --write` asks for and stores (#5518): the read and identity scopes plus Gmail's write scope. */
export const GOOGLE_TEST_WRITE_SCOPES = [...GOOGLE_TEST_SCOPES, GOOGLE_GMAIL_WRITE_SCOPE];
export const GOOGLE_TEST_NOW = Date.parse("2026-07-12T09:00:00Z");
export const GOOGLE_TEST_RECORD: GoogleTokenRecord = {
  version: 1,
  clientId: "ithaca-desktop",
  clientSecret: "loom-client-secret",
  refreshToken: "loom-refresh-token",
  account: { email: "odysseus@example.com", subject: "ithaca-owner" },
  scopes: GOOGLE_TEST_SCOPES,
  connectedAt: "2026-07-12T09:00:00Z",
};
export const GOOGLE_TEST_WRITE_RECORD: GoogleTokenRecord = {
  ...GOOGLE_TEST_RECORD,
  scopes: GOOGLE_TEST_WRITE_SCOPES,
};
export function googlePolicy(root: string, extra = "", account = "odysseus@example.com") {
  mkdirSync(join(root, "context/policies"), { recursive: true });
  writeFileSync(
    join(root, "context/policies/governance.md"),
    `---\nschema_version: 1\ngoogle:\n  enabled: true\n  account: ${account}\n  services: [gmail]\n${extra}---\n`,
  );
}
export function googleFixture() {
  const base = mkdtempSync(join(tmpdir(), "brain-google-ithaca-"));
  chmodSync(base, 0o700);
  const root = join(base, "brain"),
    home = join(base, "google"),
    credentials = join(base, "desktop.json");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(root, "brain.config.ts"), "throw new Error('must not evaluate config');\n");
  googlePolicy(root);
  writeFileSync(
    credentials,
    JSON.stringify({
      installed: { client_id: "ithaca-desktop", client_secret: "loom-client-secret" },
    }),
  );
  const env = {
    BRAIN_GOOGLE_HOME: home,
    BRAIN_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
    BRAIN_GOOGLE_ROOT_UID: String(statSync("/").uid),
  };
  return {
    base,
    root,
    home,
    credentials,
    env,
    service: (deps: Partial<StandaloneGoogleOptions> = {}) =>
      createStandaloneGoogle({ root, env, terminal: null, ...deps }),
    token: (over: Partial<GoogleTokenRecord> = {}) =>
      writeGoogleTokenFile(home, { ...GOOGLE_TEST_RECORD, ...over }, GOOGLE_TEST_KEY),
    dispose: () => rmSync(base, { recursive: true, force: true }),
  };
}
export const fakeTokenFetch = async () =>
  Response.json({ access_token: "loom-access-token", expires_in: 3600, token_type: "Bearer" });
