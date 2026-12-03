/** Standalone status only until #4208 supplies OAuth PKCE connect and the token store. */
import type { GoogleError, GooglePolicy } from "@schlessera/brain-common/internal/google-operations";
import { resolveEnv } from "../../config/env.js";
import { checkGovernancePolicy, type GovernancePolicyCheck } from "../governance-policy.js";
import { checkGoogleHome, selectGoogleHome, type GoogleHomeSelection } from "./home.js";

export type GoogleReadCommand = "gmail.search" | "gmail.thread.get" | "gmail.message.get" | "gmail.draft.get" | "gmail.labels.list";
export type GoogleCliOperation = "status" | "connect" | GoogleReadCommand;
export type GoogleEnvelope =
  | { ok: true; operation: GoogleCliOperation; data: unknown }
  | { ok: false; operation: GoogleCliOperation; error: GoogleError };

export interface GoogleStatus {
  state: "unavailable";
  reason: string;
  boundary: "standalone" | "host";
  statement: string | null;
  home: { path: string; source: GoogleHomeSelection["source"]; exists: boolean; ok: boolean; reason: string | null };
  policy: {
    status: GovernancePolicyCheck["status"]; enabled: boolean; account: string | null; services: string[];
    read: GooglePolicy["modes"]["read"]; standalone_reversible: GooglePolicy["standalone"]["reversible"];
  };
}

export const GOOGLE_STANDALONE_STATEMENT =
  "A local agent with shell access runs as you and is inside this boundary: it can read your token store. " +
  "brain google enforces policy only for calls made through brain google.";

export interface StandaloneGoogleOptions {
  root: string;
  /** Read in core's one chokepoint; tests pass their own. */
  env?: Readonly<Record<string, string | undefined>>;
}
export interface GoogleConnectInput {
  address?: string;
  write: boolean;
  remote: boolean;
  authUrl?: string;
  credentials?: string;
}
export interface StandaloneGoogle {
  status(): Promise<GoogleEnvelope>;
  connect(input: GoogleConnectInput): Promise<GoogleEnvelope>;
  read(operation: GoogleReadCommand, input: unknown): Promise<GoogleEnvelope>;
}

const CONNECT_UNAVAILABLE: GoogleError = {
  code: "unavailable", reason: "connect_unavailable",
  message: "Google connect and standalone Gmail reads are unavailable until #4208 implements OAuth PKCE connect and the standalone token store.",
};

export function createStandaloneGoogle(options: StandaloneGoogleOptions): StandaloneGoogle {
  const env = options.env ? resolveEnv(options.env as NodeJS.ProcessEnv) : resolveEnv();
  return {
    async status() {
      const check = checkGovernancePolicy(options.root), policy = check.effective.google;
      const selection = selectGoogleHome(env.google);
      const home = checkGoogleHome(selection.path, options.root, { rootUid: env.google.rootUid });
      const reason = !check.ok ? "policy_invalid" : !policy.enabled ? "not_enabled" : policy.account === null ? "no_account"
        : !policy.services.includes("gmail") ? "service_not_enabled" : !home.ok ? home.reason : "connect_unavailable";
      const data: GoogleStatus = {
        state: "unavailable", reason, boundary: selection.kind,
        statement: selection.kind === "standalone" ? GOOGLE_STANDALONE_STATEMENT : null,
        home: { path: selection.path, source: selection.source, exists: home.ok && home.exists, ok: home.ok, reason: home.ok ? null : home.reason },
        policy: { status: check.status, enabled: policy.enabled, account: policy.account, services: [...policy.services],
          read: policy.modes.read, standalone_reversible: policy.standalone.reversible },
      };
      return { ok: true, operation: "status", data };
    },
    async connect() { return { ok: false, operation: "connect", error: { ...CONNECT_UNAVAILABLE } }; },
    async read(operation) { return { ok: false, operation, error: { ...CONNECT_UNAVAILABLE } }; },
  };
}
