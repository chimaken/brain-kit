import {
  DefaultPackageManager,
  DefaultResourceLoader,
  SettingsManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import {
  buildSystemPromptAppend,
  GITHUB_TOOL_NAMES,
  GMAIL_TOOL_NAMES,
} from "@schlessera/brain-ui-sdk/server";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import type {
  CreatePiBackendOptions,
  SessionCaps,
  SessionEnv,
  SessionToolkit,
} from "./backend-options.js";
import type { BrainAccess } from "./brain-access.js";
import { createPermissionGate } from "./permission-gate.js";
import { restrictedResources } from "./restricted-resources.js";
import { createTurnContext } from "./turn-context.js";
import { createBrainTools, PI_ASK_USER_TOOL_NAME, type ToolLock } from "./tools.js";

export function createSessionResources(options: {
  backend: CreatePiBackendOptions;
  brain: BrainAccess;
  lock: ToolLock;
  allowedTools: ReadonlySet<string>;
  confirmPatterns: readonly RegExp[];
  loadExtensions: boolean;
  settingsSnapshot?: string;
  /** Settings the host fixes above project settings, such as a relayed turn's transport. */
  pinnedSettings?: Record<string, unknown>;
  /** Per-turn workers consume prepared packages; installation belongs to setup. */
  requireInstalledPackages?: boolean;
  /** Managed workers gate tools through the outer Agent hooks and host RPC. */
  managedToolSafety?: boolean;
  shellCwd?: string;
  directWrites?: boolean;
  nativeFileObservation?: import("./tools.js").BrainToolDeps["nativeFileObservation"];
  /** The worker's sandbox note, rendered by the server from its resolved mounts (#1626). */
  sandboxNote?: string;
  /** Host-owned session snapshot, read-only in this worker. */
  fixedAppend?: string;
  observeAppend?: (append: string) => void;
}) {
  const { backend, brain, lock, allowedTools, confirmPatterns, loadExtensions } = options;
  const brainPath = backend.brainPath;

  /** A fresh per-session TurnContext and the curated tools bound to it. */
  function buildToolkit(caps: SessionCaps): SessionToolkit {
    const turnContext = createTurnContext();
    const tools = createBrainTools({
      exec: backend.exec,
      brain,
      turn: turnContext,
      lock,
      shellCwd: options.shellCwd,
      directWrites: options.directWrites,
      nativeFileObservation: options.nativeFileObservation,
      capabilities: {
        policyChange: caps.policyChange,
        location: caps.location,
        activity: caps.activity,
        inbox: caps.inbox,
        mask: caps.mask,
        markup: caps.markup,
        turnTemp: caps.turnTemp,
        reference: caps.reference,
        compute: caps.compute,
        apify: caps.apify,
        attachments: caps.attachments,
        web: caps.web,
        github: caps.github,
        google: caps.google,
      },
    });
    return { tools, turnContext };
  }

  /**
   * Worker-local resource loader: skills, context files, extensions AND the
   * permission gate (an inline extension closing over this session's turn
   * holder). Built per session — not shared — because the gate must reach this
   * session's live bridge and the system-prompt append carries this session's
   * client environment.
   *
   * A loader failure is FATAL for the session, not a degrade-and-continue:
   * without the loader there is no permission gate, and running extension or
   * curated mutating tools ungated is worse than failing the turn loudly.
   */
  async function build(
    toolkit: SessionToolkit,
    env: SessionEnv,
  ): Promise<{ loader: DefaultResourceLoader; settingsManager: SettingsManager }> {
    const agentDir = getAgentDir();
    if (env.autonomous?.containment === "restricted") {
      return restrictedResources(
        brainPath,
        agentDir,
        env.autonomous,
        options.sandboxNote,
        createPermissionGate({
          turn: toolkit.turnContext,
          allowedTools: new Set(env.autonomous.allowedTools),
          confirmPatterns,
        }),
        options.managedToolSafety,
      );
    }
    const settingsManager =
      options.settingsSnapshot !== undefined
        ? SettingsManager.inMemory({
            ...JSON.parse(options.settingsSnapshot),
            ...SettingsManager.create(brainPath, agentDir).getProjectSettings(),
            ...options.pinnedSettings,
          })
        : SettingsManager.create(brainPath, agentDir);
    if (options.requireInstalledPackages) {
      await new DefaultPackageManager({ cwd: brainPath, agentDir, settingsManager }).resolve(
        async (source) => {
          throw new Error(
            `Pi worker requires prepared package resources: ${source}. Install or update them before starting a turn.`,
          );
        },
      );
    }
    const subagentTool =
      loadExtensions && hasPackage(settingsManager, "pi-subagents") ? "subagent" : false;
    const brief =
      env.autonomous?.systemPromptAppend ??
      buildAppend(backend, env, subagentTool, Boolean(options.shellCwd));
    const append = env.autonomous
      ? [brief, options.sandboxNote].filter(Boolean).join("\n\n")
      : (options.fixedAppend ??
        [
          buildAppend(
            backend,
            {
              ...env,
              client: undefined,
              turnBudgetMs: undefined,
              caps: {
                policyChange: true,
                askUser: true,
                askUserList: true,
                askUserRank: true,
                askUserForm: true,
                location: true,
                activity: true,
                inbox: true,
                mask: true,
                markup: true,
                turnTemp: true,
                reference: true,
                compute: true,
                web: true,
                github: true,
                google: true,
              },
            },
            subagentTool,
            Boolean(options.shellCwd),
          ),
          env.sessionBudgetLimits,
        ]
          .filter(Boolean)
          .join("\n\n"));
    options.observeAppend?.(append);
    const loader = new DefaultResourceLoader({
      cwd: brainPath,
      agentDir,
      settingsManager,
      noExtensions: !loadExtensions,
      extensionFactories: options.managedToolSafety
        ? []
        : [
            createPermissionGate({
              turn: toolkit.turnContext,
              allowedTools: env.autonomous ? new Set(env.autonomous.allowedTools) : allowedTools,
              confirmPatterns,
            }),
          ],
      agentsFilesOverride: withCwdContextFiles,
      ...(append ? { appendSystemPromptOverride: (base: string[]) => [...base, append] } : {}),
    });
    await loader.reload();
    return { loader, settingsManager };
  }

  /**
   * Ensure BOTH cwd context files load. pi's own discovery takes the FIRST of
   * AGENTS.md / CLAUDE.md per directory, but the Claude backend reads
   * CLAUDE.md — a brain repo carrying both (AGENTS.md as a managed skills
   * index, CLAUDE.md as the instructions) would give the two backends
   * different context. Loading both keeps the backends aligned; duplicates
   * are filtered by path.
   */
  function withCwdContextFiles(base: { agentsFiles: Array<{ path: string; content: string }> }): {
    agentsFiles: Array<{ path: string; content: string }>;
  } {
    const files = [...base.agentsFiles];
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(brainPath, name);
      if (files.some((f) => f.path === path) || !existsSync(path)) continue;
      try {
        files.push({ path, content: readFileSync(path, "utf-8") });
      } catch (err) {
        backend.log?.("warn", "failed to read context file", {
          path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { agentsFiles: files };
  }

  return { buildToolkit, build };
}

function buildAppend(
  options: CreatePiBackendOptions,
  env: SessionEnv,
  subagentTool: string | false,
  perTurnProcess: boolean,
): string {
  // The chat-surface brief for one session: what the answer renders into
  // (diagrams, share blocks), which bridge tools exist, the reader's device.
  // Production workers reopen each turn. The host retains the exact first
  // append across workers; live device/sandbox facts are new-tail context.
  return (
    options.systemPromptAppend ??
    buildSystemPromptAppend({
      ...(env.client ? { client: env.client } : {}),
      ...(env.turnBudgetMs ? { turnBudgetMs: env.turnBudgetMs } : {}),
      // The host-owned web tools (#3686), listed in every interactive
      // session: the brief says what they do not offer. The worker never
      // reads the host's web configuration.
      ...(env.caps.web ? { webTools: true } : {}),
      // The host GitHub tools (#3797), listed in every interactive session.
      ...(env.caps.github
        ? {
            githubTools: {
              read: GITHUB_TOOL_NAMES.read,
              search: GITHUB_TOOL_NAMES.search,
              create: GITHUB_TOOL_NAMES.create,
              comment: GITHUB_TOOL_NAMES.comment,
            },
          }
        : {}),
      // The host Gmail tools (#4207), listed in every interactive session.
      ...(env.caps.google
        ? {
            googleTools: {
              search: GMAIL_TOOL_NAMES.search,
              read: GMAIL_TOOL_NAMES.read,
              modify: GMAIL_TOOL_NAMES.modify,
              trash: GMAIL_TOOL_NAMES.trash,
              draft: GMAIL_TOOL_NAMES.draft,
              send: GMAIL_TOOL_NAMES.send,
            },
          }
        : {}),
      // Named only when the bridge actually provides the handler — the toolkit
      // registers each tool on the same condition.
      tools: {
        policyChange: env.caps.policyChange ? "propose_policy_change" : undefined,
        askUser: env.caps.askUser && PI_ASK_USER_TOOL_NAME,
        askUserList: env.caps.askUserList && "ask_user_list",
        askUserRank: env.caps.askUserRank && "ask_user_rank",
        askUserForm: env.caps.askUserForm && "ask_user_form",
        location: env.caps.location && "get_current_location",
        activity: env.caps.activity && "query_activity",
        inboxList: env.caps.inbox && "inbox_list",
        inboxGet: env.caps.inbox && "inbox_get",
        inboxAdd: env.caps.inbox && "inbox_add",
        resolveAction: env.caps.inbox && "resolve_action",
        completeShare: env.caps.inbox && "complete_share",
        mask: env.caps.mask && "request_image_mask",
        markup: env.caps.markup === true && "request_image_markup",
        turnTemp: env.caps.turnTemp === true && "turn_temp",
        referenceSource: env.caps.reference === true && "reference_source",
        referenceWorktree: env.caps.reference === true && "reference_worktree",
        referenceRead: env.caps.reference === true && "reference_read",
        computeHealth: env.caps.compute === true && "brain_compute_health",
        computePlan: env.caps.compute === true && "brain_compute_plan",
        computeRun: env.caps.compute === true && "brain_compute_run",
        computeStatus: env.caps.compute === true && "brain_compute_status",
        computeCancel: env.caps.compute === true && "brain_compute_cancel",
        computeCollect: env.caps.compute === true && "brain_compute_collect",
        // Always registered: it needs nothing from the bridge.
        block: "show_block",
      },
      // How THIS backend executes: production uses a fresh per-turn worker,
      // sibling tool calls run concurrently, and the fan-out tool
      // exists only when the pi-subagents package is installed — naming a
      // missing tool would send the model after it.
      execution: {
        perTurnProcess,
        parallelToolCalls: true,
        subagentTool,
      },
    })
  );
}

/**
 * Whether the pi-subagents package is installed (global or project scope),
 * read from the same settings the extension loader consults. Presence in the
 * package list is the honest signal available at session build; a package that
 * is installed but fails to load simply leaves the model with a named tool
 * that errors — the same failure mode any extension has.
 */
function hasPackage(settingsManager: SettingsManager, name: string): boolean {
  try {
    const settings = settingsManager.getGlobalSettings() as {
      packages?: Array<string | { source?: string }>;
    };
    const sources = (settings.packages ?? []).map((p) =>
      typeof p === "string" ? p : (p.source ?? ""),
    );
    return sources.some((src) => src.includes(name));
  } catch {
    return false;
  }
}
