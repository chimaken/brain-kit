import type {
  ModuleSettingsField,
  ModuleSettingsOption,
} from "@schlessera/brain-common/internal/module-settings-fields";

export type { ModuleSettingsField, ModuleSettingsOption };

export interface ModuleSettingsSnapshot {
  module: string;
  key: string;
  state: "active" | "dormant";
  canBeDormant: boolean;
  dormancyReason: string | null;
  schema: Record<string, unknown>;
  values: unknown;
  inherited: unknown;
  overrides: Record<string, unknown>;
  provenance: Record<string, "default" | "brain-config" | "saved" | "migrated">;
  inheritedProvenance: Record<string, "default" | "brain-config">;
  notes: Array<{ key: string; text: string }>;
  revision: string;
  ui: {
    fields: ModuleSettingsField[];
    actions: Array<{ id: string; label: string; help: string; command: string[]; confirm: string }>;
    migration: { label: string; help?: string | null; target: string | null } | null;
  };
  changed?: boolean;
  commit?: string | null;
}

export interface ModuleSettingsFailure {
  error: string;
  status: 404 | 409 | 422 | 500;
  errors: Array<{ path: string; message: string }>;
}

/** Metadata only: the server never chooses client code or loads these declarations. */
export interface ContentRendererDeclaration {
  module: string;
  version: string | null;
  name: string;
  fences: readonly string[];
  extensions: readonly string[];
}

export interface ConfiguredModule {
  /** Package version; null for an unversioned local module. */
  version?: string | null;
  /** Renderer metadata only; server consumers never import these specifiers. */
  renderers?: Record<
    string,
    { fences?: string[]; extensions?: string[]; client: string; static?: string }
  >;
  name: string;
  key: string;
  description: string | null;
  state?: "active" | "dormant" | "unavailable";
  error?: string;
  contextTokens?: number;
  settings?: boolean;
  canBeDormant?: boolean;
  dormancyReason?: string | null;
}

export interface ModuleSettingsMigrationPreview {
  source: string;
  summary?: string;
  revision: string;
  values: Record<string, unknown>;
  original?: unknown;
  moved?: unknown;
  retained?: unknown;
  parserEquivalent?: boolean;
  alreadyMoved?: boolean;
  warnings?: string[];
  paths: string[];
}
