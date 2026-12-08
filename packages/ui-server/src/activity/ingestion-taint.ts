/** Which completed tool calls ingested untrusted content (G6); this grants no tool authority. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { z } from "zod";
import type { InputSafetyOutputStatus } from "@schlessera/brain-ui-sdk/server";
import { posix } from "node:path";
import {
  WORKER_AREA_ROOT,
  WORKER_REFERENCE_ROOT,
  WORKER_WORKTREE_ROOT,
} from "@schlessera/brain-host-runtime/internal";
import { commandTaintSource } from "./command-taint.js";
import type { WorkerPathResolution } from "./worker-view.js";

type IngestionSource =
  | "web_fetch"
  | "web_search"
  | "staged_share"
  | "chat_attachment"
  | "workspace_read"
  | "mcp_document"
  | "user_marked"
  | "fetching_command"
  | "unclassified_command"
  | "compute_output"
  | "legacy_unknown";

/** Whether a brain-relative path carries the user's untrusted mark (#2673). */
export type MarkedLookup = (path: string) => boolean;

/** Claude's web tools and Pi's host-owned ones (#3685): stored-content reads and source checks return external pages too. */
const WEB_TOOLS: Record<string, IngestionSource> = {
  WebFetch: "web_fetch",
  WebSearch: "web_search",
  fetch_content: "web_fetch",
  web_search: "web_search",
  get_search_content: "web_fetch",
  source_check: "web_search",
};
/** brain-kit's own MCP servers serve brain content; every other server's result is an external document. */
const BRAIN_MCP_SERVERS = new Set(["brain", "brain-ui"]);
/** File tools and the input key naming the path they read. Edit results quote the file. */
const FILE_TOOLS: Record<string, string> = {
  Read: "file_path",
  Edit: "file_path",
  NotebookEdit: "notebook_path",
  Grep: "path",
  Glob: "path",
  read_file: "path",
  edit_file: "path",
  grep: "path",
  brain_read: "path",
  brain_read_base: "path",
};
/** The host's compute collect tool on either backend; the worker brain server's copy is disallowed. */
const COMPUTE_OUTPUT_TOOLS = new Set([
  "brain_compute_collect",
  "mcp__brain-ui__brain_compute_collect",
]);
/** The host's attachment reader on either backend (#3154): every call names a user-attached original, successful or not. */
const ATTACHMENT_READ_TOOLS = new Set(["read_attachment", "mcp__brain-ui__read_attachment"]);
/** Tools whose output lists the paths they matched, so a search from an ancestor directory is visible. */
const SEARCH_TOOLS = new Set(["Grep", "Glob", "grep"]);

/** The untrusted area a brain-relative path leads with. */
function leadingArea(relative: string): IngestionSource | null {
  const [first, second] = relative.split("/");
  return first === "workspaces"
    ? "workspace_read"
    : first === ".brain-ui" && second === "inbox"
      ? "staged_share"
      : first === ".brain-ui" && second === "attachments"
        ? "chat_attachment"
        : null;
}
/** An area segment anywhere: for a view whose root the host cannot name. */
function anyArea(path: string): IngestionSource | null {
  const segments = path.split("/");
  if (segments.includes("workspaces")) return "workspace_read";
  if (segments.some((segment, index) => segment === ".brain-ui" && segments[index + 1] === "inbox"))
    return "staged_share";
  return segments.some(
    (segment, index) => segment === ".brain-ui" && segments[index + 1] === "attachments",
  )
    ? "chat_attachment"
    : null;
}
function normalizedBrainRoots(
  brainPath: string | undefined,
  brainAliases?: readonly string[],
): string[] {
  const roots: string[] = [];
  for (const candidate of [brainPath, ...(brainAliases ?? [])]) {
    if (!candidate) continue;
    const normalized = posix.normalize(candidate).replace(/\/$/, "");
    if (normalized && !roots.includes(normalized)) roots.push(normalized);
  }
  return roots;
}

/**
 * The untrusted area a path names. Relative paths resolve against the brain
 * (the worker's cwd) and absolute ones are normalized first, so `.` and `..`
 * cannot hide an area. Below the brain or the strict area root the area must
 * lead; any other absolute path is a view the host cannot name, so an area
 * segment anywhere in it counts.
 */
function pathSource(
  path: string,
  brainPath: string | undefined,
  cwd?: string,
  brainAliases?: readonly string[],
): IngestionSource | null {
  if (!path) return null;
  const roots = normalizedBrainRoots(brainPath, brainAliases);
  const base = cwd?.startsWith("/") ? cwd : roots[0];
  if (!path.startsWith("/") && !base) {
    const relative = posix.normalize(path);
    return relative.startsWith("../") ? anyArea(relative) : leadingArea(relative);
  }
  const absolute = path.startsWith("/") ? posix.normalize(path) : posix.resolve(base!, path);
  // A sealed acquisition or writable snapshot alone proves no actual read
  // provenance. Ordinary file tools retain the workspace restriction.
  if (
    [WORKER_REFERENCE_ROOT, WORKER_WORKTREE_ROOT].some((root) =>
      isWithin(root, absolute, { includeRoot: true }),
    )
  )
    return "workspace_read";
  for (const root of [...roots, WORKER_AREA_ROOT]) {
    if (root && isWithin(root, absolute, { includeRoot: false }))
      return leadingArea(absolute.slice(root.length + 1));
  }
  return anyArea(absolute);
}

/**
 * The brain-relative record key a file-tool path names, or null when it names
 * nothing inside the brain. A relative path resolves against the call's
 * reported `cwd` when known (else the brain); an absolute one only counts
 * below the brain's host path (or canonical alias when the host brain path is
 * a symlink), so a view the host cannot name is not matched against marks.
 */
function brainRelative(
  path: string,
  brainPath: string | undefined,
  cwd?: string,
  brainAliases?: readonly string[],
): string | null {
  if (!path) return null;
  const roots = normalizedBrainRoots(brainPath, brainAliases);
  let relative: string;
  if (!path.startsWith("/") && !(cwd?.startsWith("/") && roots.length > 0))
    relative = posix.normalize(path);
  else {
    const absolute = path.startsWith("/") ? posix.normalize(path) : posix.resolve(cwd!, path);
    const matched = roots.find((root) => isWithin(root, absolute, { includeRoot: false }));
    if (!matched) return null;
    relative = absolute.slice(matched.length + 1);
  }
  relative = relative.replace(/\/$/, "");
  return relative && relative !== "." && relative !== ".." && !relative.startsWith("../")
    ? relative
    : null;
}

/** The area a path reads, else whether it names a file the user marked untrusted. */
function fileSource(
  path: string,
  brainPath: string | undefined,
  marked: MarkedLookup | undefined,
  cwd?: string,
  brainAliases?: readonly string[],
): IngestionSource | null {
  const area = pathSource(path, brainPath, cwd, brainAliases);
  if (area || !marked) return area;
  const relative = brainRelative(path, brainPath, cwd, brainAliases);
  return relative !== null && marked(relative) ? "user_marked" : null;
}

/**
 * The source a call's input already establishes, before its result arrives.
 * On a turn behind the egress proxy (`shellProxied`), the proxy's admitted
 * connections are the shell signal, so the command classifier is skipped
 * (#3429). A shell read of an untrusted file is then not detected: path
 * detection is not extended to shell arguments.
 */
export function inputTaintSource(
  tool: string,
  input: unknown,
  brainPath?: string,
  marked?: MarkedLookup,
  shellProxied = false,
  cwd?: string,
): IngestionSource | null {
  const command = shellProxied ? null : commandTaintSource(tool, input);
  if (command) return command;
  if (WEB_TOOLS[tool]) return WEB_TOOLS[tool];
  // A collected external compute job returns a remote machine's output (#3108).
  if (COMPUTE_OUTPUT_TOOLS.has(tool)) return "compute_output";
  if (ATTACHMENT_READ_TOOLS.has(tool)) return "chat_attachment";
  if (tool === "reference_read" || tool === "mcp__brain-ui__reference_read")
    return "workspace_read";
  const server = /^mcp__(.+?)__/.exec(tool)?.[1];
  if (server !== undefined && !BRAIN_MCP_SERVERS.has(server)) return "mcp_document";
  // brain-kit's own document readers can still name a file in an untrusted area.
  const key = FILE_TOOLS[tool.replace(/^mcp__brain(?:-ui)?__/, "")];
  const path =
    key && input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
  return typeof path === "string" ? fileSource(path, brainPath, marked, cwd) : null;
}

/** Independent detector signals; `key` is local correlation, never persisted raw. */
export interface IngestionSignal {
  source: IngestionSource;
  detector:
    | "tool_web_input"
    | "tool_file_input"
    | "tool_search_output"
    | "external_mcp_input"
    | "attachment_input"
    | "compute_input"
    | "unproxied_shell_input"
    | "explicit_untrusted_input";
  key: string;
}

/** User-controlled keys cannot alias synthetic coverage evidence. */
export function ingestionSignalIdentity(signal: IngestionSignal): string {
  const kind =
    signal.source === "legacy_unknown"
      ? "synthetic"
      : signal.detector === "explicit_untrusted_input" || signal.detector === "tool_web_input"
        ? "user"
        : "structural";
  return JSON.stringify([kind, signal.source, signal.detector, signal.key]);
}

function fileSignals(
  path: string,
  brainPath: string | undefined,
  marked: MarkedLookup | undefined,
  detector: "tool_file_input" | "tool_search_output",
  cwd?: string,
  brainAliases?: readonly string[],
): IngestionSignal[] {
  if (Buffer.byteLength(path) > 1024)
    return [{ source: "legacy_unknown", detector, key: "unknown_path" }];
  const normalized =
    !path.startsWith("/") && cwd?.startsWith("/")
      ? posix.resolve(cwd, path)
      : posix.normalize(path);
  const result: IngestionSignal[] = [];
  const area = pathSource(path, brainPath, cwd, brainAliases);
  if (area) result.push({ source: area, detector, key: normalized });
  const relative = brainRelative(path, brainPath, cwd, brainAliases);
  // A workspace/staged/attachment signal must never hide the explicit mark.
  try {
    if (relative !== null && marked?.(relative))
      result.push({ source: "user_marked", detector: "explicit_untrusted_input", key: relative });
  } catch {
    result.push({ source: "legacy_unknown", detector, key: "unknown_mark" });
  }
  return result;
}

export function inputTaintSignals(
  tool: string,
  input: unknown,
  brainPath?: string,
  marked?: MarkedLookup,
  shellProxied = false,
  cwd?: string,
  options?: {
    brainAliases?: readonly string[];
    cwdConflict?: boolean;
    conflictCwds?: readonly string[];
  },
): IngestionSignal[] {
  const source = inputTaintSource(tool, input, brainPath, undefined, shellProxied, cwd);
  if (tool === "reference_read" || tool === "mcp__brain-ui__reference_read")
    return [{ source: "workspace_read", detector: "tool_file_input", key: "managed_reference" }];
  const key = FILE_TOOLS[tool.replace(/^mcp__brain(?:-ui)?__/, "")];
  const path =
    key && input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined;
  if (typeof path === "string") {
    if (options?.cwdConflict && !path.startsWith("/")) {
      const seen = new Set<string>();
      const collected: IngestionSignal[] = [];
      for (const candidateCwd of [undefined, ...(options.conflictCwds ?? [])]) {
        for (const signal of fileSignals(
          path,
          brainPath,
          marked,
          "tool_file_input",
          candidateCwd,
          options.brainAliases,
        )) {
          const id = ingestionSignalIdentity(signal);
          if (!seen.has(id)) {
            seen.add(id);
            collected.push(signal);
          }
        }
      }
      const unknown: IngestionSignal = {
        source: "legacy_unknown",
        detector: "tool_file_input",
        key: "unknown_cwd",
      };
      if (!seen.has(ingestionSignalIdentity(unknown))) collected.push(unknown);
      return collected;
    }
    return fileSignals(path, brainPath, marked, "tool_file_input", cwd, options?.brainAliases);
  }
  if (!source) return [];
  if (source === "web_fetch" || source === "web_search") {
    const object = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const keys = source === "web_fetch" ? ["url", "urls"] : ["query", "queries", "claim"];
    const values = keys.flatMap((key) =>
      typeof object[key] === "string"
        ? [object[key] as string]
        : Array.isArray(object[key])
          ? (object[key] as unknown[]).filter((v): v is string => typeof v === "string")
          : [],
    );
    const incomplete =
      values.length > 256 || values.some((value) => Buffer.byteLength(value) > 2048);
    const kept = values
      .slice(0, incomplete ? 255 : 256)
      .filter((value) => Buffer.byteLength(value) <= 2048);
    const result: IngestionSignal[] = [...new Set(kept.length ? kept : ["unknown_input"])].map(
      (key) => ({ source, detector: "tool_web_input" as const, key }),
    );
    if (incomplete)
      result.push({
        source: "legacy_unknown",
        detector: "tool_web_input",
        key: "unknown_remainder",
      });
    return result;
  }
  const detector =
    source === "compute_output"
      ? "compute_input"
      : source === "chat_attachment"
        ? "attachment_input"
        : source === "mcp_document"
          ? "external_mcp_input"
          : "unproxied_shell_input";
  return [{ source, detector, key: "input" }];
}

/** Admitted format only. Invalid or incomplete output always retains unknown coverage. */
interface SearchOutputContext {
  unverifiedNote?: boolean;
  displayOnly?: boolean;
  backendId?: string;
  outputMode?: string;
  lineNumbers?: boolean;
  contextRows?: boolean;
  offset?: number;
  limit?: number;
  outputComplete?: boolean;
  /** True when `Grep` supplied an explicit path other than `.`, so rows may omit filenames (#4943). */
  explicitPath?: boolean;
  /** True when the host's single view resolver proved the explicit searched path is a directory (G1-G3). */
  directoryVerified?: boolean;
  /** Runtime-reported working directory for this call (G1). */
  cwd?: string;
  /** True when hooks for this call reported conflicting working directories (G1). */
  cwdConflict?: boolean;
  /** Distinct observed working directories when `cwdConflict` is true, so marks under any observed cwd survive. */
  conflictCwds?: readonly string[];
  /** Canonical/alias brain roots when the host brainPath is a symlink. */
  brainAliases?: readonly string[];
  /** Single host view resolver bound to the worker's stable checkpoint and `cwd` (G1-G3). */
  resolvePath?: (path: string) => WorkerPathResolution;
}
// Installed SDK: GlobInput/GrepInput and GlobOutput/GrepOutput in
// @anthropic-ai/claude-agent-sdk/sdk-tools.d.ts:905-983,3506-3545. Pi's shipped grep and text
// envelope are (`grepTool`, `packages/ui-backend-pi/src/file-tools.ts`)
// and (`textResult`, `packages/ui-backend-pi/src/tool-kit.ts`).
const natural = z.number().int().nonnegative().safe();
const globOutput = z
  .object({
    durationMs: z.number().finite().nonnegative(),
    numFiles: natural,
    filenames: z.array(z.string()),
    truncated: z.boolean(),
    totalMatches: natural.optional(),
    countIsComplete: z.boolean().optional(),
  })
  .strict();
const grepOutput = z
  .object({
    mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    numFiles: natural,
    filenames: z.array(z.string()),
    content: z.string().optional(),
    numLines: natural.optional(),
    numMatches: natural.optional(),
    totalFiles: natural.optional(),
    totalLines: natural.optional(),
    appliedLimit: natural.optional(),
    appliedOffset: natural.optional(),
  })
  .strict();

/** Process evidence is mandatory for Pi search; omission never proves success. */
export function searchOutputComplete(
  output: string,
  status: InputSafetyOutputStatus | undefined,
  requireProcess = false,
): boolean | undefined {
  if (status === undefined) return requireProcess ? false : undefined;
  if (
    requireProcess &&
    (status.exitCode === undefined || status.stderr === undefined || status.truncated === undefined)
  )
    return false;
  return (
    status.complete &&
    status.stderr !== true &&
    status.truncated !== true &&
    (status.exitCode === undefined ||
      (status.exitCode === 0 && output.length > 0 && output !== "No matches.") ||
      (status.exitCode === 1 && output === "No matches."))
  );
}

/** Parse complete top-level fields within the byte budget. An oversized content
 * string must not erase a preceding, independently complete filenames array. */
function completeSearchFields(prefix: string): unknown {
  const fields: Record<string, unknown> = Object.create(null);
  const first = prefix.search(/\S/);
  if (prefix[first] !== "{") return fields;
  let start = first + 1,
    depth = 1,
    quoted = false,
    escaped = false;
  const keep = (end: number) => {
    try {
      Object.assign(fields, JSON.parse("{" + prefix.slice(start, end) + "}"));
    } catch {
      /* Only independently complete fields survive. */
    }
  };
  for (let i = start; i < prefix.length; i++) {
    const c = prefix[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') {
      quoted = true;
      continue;
    }
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") {
      if (depth === 1) {
        keep(i);
        break;
      }
      depth--;
    } else if (c === "," && depth === 1) {
      keep(i);
      start = i + 1;
    }
  }
  // The last top-level field may be an unfinished filenames array. Its
  // independently closed string elements remain identifiable before the cut.
  const tail = prefix.slice(start),
    key = /^\s*("(?:[^"\\]|\\.)*")\s*:\s*\[/.exec(tail);
  let filenameKey = false;
  try {
    filenameKey = !!key && JSON.parse(key[1]!) === "filenames";
  } catch {
    /* Invalid keys cannot identify an array. */
  }
  if (key && filenameKey) {
    const paths: string[] = [];
    let level = 1,
      inString = false,
      escape = false,
      token = -1;
    for (let i = key[0].length; i < tail.length && level > 0; i++) {
      const c = tail[i];
      if (inString) {
        if (escape) escape = false;
        else if (c === "\\") escape = true;
        else if (c === '"') {
          inString = false;
          if (token >= 0) {
            try {
              paths.push(JSON.parse(tail.slice(token, i + 1)));
            } catch {
              /* Malformed strings cannot identify a path. */
            }
            token = -1;
          }
        }
      } else if (c === '"') {
        inString = true;
        token = level === 1 ? i : -1;
      } else if (c === "[" || c === "{") level++;
      else if (c === "]" || c === "}") level--;
    }
    fields.filenames = [...(Array.isArray(fields.filenames) ? fields.filenames : []), ...paths];
  }
  return fields;
}

export function outputTaintSignals(
  tool: string,
  output: string,
  brainPath?: string,
  marked?: MarkedLookup,
  context?: SearchOutputContext,
): IngestionSignal[] {
  if (!SEARCH_TOOLS.has(tool)) return [];
  const result: IngestionSignal[] = [],
    seen = new Set<string>(),
    contentPaths = new Set<string>();
  let unknown = false;
  try {
    const oversized = Buffer.byteLength(output) > 1048576;
    if (oversized)
      output = Buffer.from(output.slice(0, 1048576)).subarray(0, 1048576).toString("utf8");
    unknown =
      oversized ||
      context?.outputComplete === false ||
      context?.unverifiedNote === true ||
      context?.displayOnly === true;
    const add = (path: string) => {
      if (!path || path.includes("\0")) {
        unknown = true;
        return;
      }
      const relativeConflict = Boolean(context?.cwdConflict && !path.startsWith("/"));
      if (relativeConflict) unknown = true;
      const cwdsToCheck: readonly (string | undefined)[] = relativeConflict
        ? [undefined, ...(context?.conflictCwds ?? [])]
        : [context?.cwd];
      for (const candidateCwd of cwdsToCheck) {
        for (const signal of fileSignals(
          path,
          brainPath,
          marked,
          "tool_search_output",
          candidateCwd,
          context?.brainAliases,
        )) {
          if (signal.source === "legacy_unknown") {
            unknown = true;
            continue;
          }
          const key = ingestionSignalIdentity(signal);
          if (seen.has(key)) continue;
          if (result.length >= 256) {
            unknown = true;
            continue;
          }
          seen.add(key);
          result.push(signal);
        }
      }
    };
    const inspectJoined = (
      rawLines: readonly string[],
      linePrefixes: readonly (readonly string[])[],
      canCheckView: boolean,
    ) => {
      let joinChecks = 0;
      const joinedCwds: readonly (string | undefined)[] = context?.cwdConflict
        ? [undefined, ...(context.conflictCwds ?? [])]
        : [context?.cwd];
      joins: for (let start = 0; start < rawLines.length - 1; start++) {
        let prefix = rawLines[start]!;
        for (let end = start + 1; end < rawLines.length; end++) {
          const prefixWithNl = `${prefix}\n`;
          if (Buffer.byteLength(prefixWithNl) > 1024) break;
          for (const tail of linePrefixes[end]!) {
            if (!tail) continue;
            const joined = prefixWithNl + tail;
            if (Buffer.byteLength(joined) > 1024) continue;
            if (++joinChecks > 4096) break joins;
            for (const candidateCwd of joinedCwds) {
              const relative = brainRelative(
                joined,
                brainPath,
                candidateCwd,
                context?.brainAliases,
              );
              try {
                if (relative !== null && marked?.(relative)) {
                  add(joined);
                  unknown = true;
                }
              } catch {
                unknown = true;
              }
            }
            if (canCheckView && context?.resolvePath) {
              try {
                if (context.resolvePath(joined).kind === "file") {
                  add(joined);
                  unknown = true;
                }
              } catch {
                unknown = true;
              }
            }
          }
          prefix = prefixWithNl + rawLines[end]!;
        }
      }
    };
    const content = (text: string, numbers: boolean, canCertify = false) => {
      const rawLines = text.split("\n");
      const lineCandidates: string[][] = [];
      for (const line of rawLines) {
        if (line === "--" && context?.contextRows) {
          lineCandidates.push([]);
          continue;
        }
        if (!line) {
          unknown = true;
          lineCandidates.push([]);
          continue;
        }
        const candidates: string[] = [];
        let overflow = false;
        // No line numbers: every colon could separate the filename and content.
        // With numbers: lookahead preserves overlapping `:2:7:` candidates.
        for (const split of line.matchAll(
          numbers
            ? context?.contextRows
              ? /(?=([:-])[1-9][0-9]*\1)/g
              : /(?=(:)[1-9][0-9]*\1)/g
            : context?.contextRows
              ? /(?=[:\-])/g
              : /(?=:)/g,
        )) {
          if (candidates.length >= 256) {
            overflow = true;
            unknown = true;
            break;
          }
          candidates.push(line.slice(0, split.index));
        }
        lineCandidates.push(candidates);
        if (overflow || candidates.length === 0) {
          unknown = true;
          for (const candidate of candidates) {
            contentPaths.add(candidate);
            add(candidate);
          }
          continue;
        }
        if (candidates.length === 1) {
          const only = candidates[0]!;
          contentPaths.add(only);
          add(only);
          continue;
        }
        // Multiple separator candidates: certify only when the single host view
        // resolver proves exactly one regular file and rules out every other boundary (G1-G3).
        let certified: string | undefined;
        if (canCertify && context?.resolvePath) {
          const present: string[] = [];
          let uncertain = false;
          for (const candidate of candidates) {
            if (!candidate || candidate.includes("\0")) {
              uncertain = true;
              continue;
            }
            let resolution: WorkerPathResolution;
            try {
              resolution = context.resolvePath(candidate);
            } catch {
              resolution = { kind: "unknown" };
            }
            if (resolution.kind === "file") present.push(candidate);
            else if (resolution.kind === "unknown") uncertain = true;
          }
          if (!uncertain && present.length === 1) certified = present[0];
        }
        if (certified !== undefined) {
          contentPaths.add(certified);
          add(certified);
        } else {
          unknown = true;
          for (const candidate of candidates) {
            contentPaths.add(candidate);
            add(candidate);
          }
        }
      }
      if (rawLines.length >= 2) inspectJoined(rawLines, lineCandidates, canCertify);
    };
    // Validation decides completeness, never whether an independently typed
    // filename survives a malformed sibling or unrelated metadata field.
    const salvage = (value: unknown, mode?: string) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const fields = value as Record<string, unknown>;
      if (Array.isArray(fields.filenames))
        for (const path of fields.filenames) if (typeof path === "string") add(path);
      if (typeof fields.content !== "string" || !fields.content) return;
      if (mode === "content") content(fields.content, context?.lineNumbers !== false);
      if (mode === "count")
        for (const line of fields.content.split("\n")) {
          const split = /:([1-9][0-9]*)$/.exec(line);
          if (split) add(line.slice(0, split.index));
        }
    };
    const display = context?.displayOnly && (tool === "Glob" || tool === "Grep");
    let parsed: unknown;
    if (!display && (tool === "Glob" || tool === "Grep"))
      try {
        parsed = oversized ? completeSearchFields(output) : JSON.parse(output);
      } catch {
        parsed = completeSearchFields(output);
        unknown = true;
      }
    if (display) {
      // SDK display text has no filename framing and cannot establish a supported
      // complete empty result (`displayOnly` already sets `unknown = true`).
      // Never reinterpret a literal filename as JSON; preserve known paths and
      // retain boundary uncertainty.
      if (output.length) {
        const lines = output.split("\n");
        // Literal filenames are candidates only in filename mode. Match text
        // is not a filename and must not consume the path budget.
        // Older display frames omit the selector even when they carry numbered
        // match rows. Observe those path candidates without assuming the native
        // default filename mode; exact literal marks remain independent.
        const legacy = tool === "Grep" && context.outputMode === "legacy";
        const filenames = tool === "Glob" || context.outputMode === "files_with_matches" || legacy;
        if (filenames)
          for (const line of lines)
            if (line) {
              if (legacy && /:[1-9][0-9]*:/.test(line)) {
                content(line, true);
                const relative =
                  Buffer.byteLength(line) <= 1024
                    ? brainRelative(line, brainPath, undefined, context?.brainAliases)
                    : null;
                try {
                  if (relative !== null && marked?.(relative)) add(line);
                } catch {
                  unknown = true;
                }
              } else add(line);
            }
        let candidates = 0;
        joins: for (let span = 2; filenames && span <= lines.length; span++)
          for (let start = 0; start + span <= lines.length; start++) {
            if (++candidates > 4096) break joins;
            const joined = lines.slice(start, start + span).join("\n");
            if (Buffer.byteLength(joined) > 1024) continue;
            const relative = brainRelative(joined, brainPath, undefined, context?.brainAliases);
            try {
              if (relative !== null && marked?.(relative)) add(joined);
            } catch {
              unknown = true;
            }
          }
        if (context.outputMode === "content")
          content(lines.join("\n"), context.lineNumbers !== false);
        if (context.outputMode === "count")
          for (const line of lines) {
            const split = /:([1-9][0-9]*)$/.exec(line);
            if (split) add(line.slice(0, split.index));
          }
      }
    } else if (tool === "grep" && (context === undefined || context.backendId === "pi")) {
      // (`safetyResultInput`, `packages/ui-backend-pi/src/worker-protocol.ts`)
      // joins the shipped tool's text. No JSON envelope is part of this format.
      if (output !== "No matches.") {
        if (!output.includes("\0")) {
          // Retained text from older runtimes cannot prove filename boundaries:
          // even several valid-looking rows can be one newline-bearing path.
          unknown = true;
          for (const line of output.split("\n")) content(line, true);
        } else {
          let offset = 0;
          while (offset < output.length) {
            const nul = output.indexOf("\0", offset);
            if (nul < 0) {
              unknown = true;
              break;
            }
            const prefix = output.slice(offset, nul);
            if (!prefix.endsWith(":")) unknown = true;
            add(prefix.endsWith(":") ? prefix.slice(0, -1) : prefix);
            const end = output.indexOf("\n", nul + 1);
            const row = output.slice(nul + 1, end < 0 ? output.length : end);
            if (!/^[1-9][0-9]*:[^\n\0]*$/.test(row) || end < 0) unknown = true;
            if (end < 0) break;
            offset = end + 1;
          }
        }
      }
    } else if ((context?.backendId ?? "claude") === "claude" && tool === "Glob") {
      const checked = globOutput.safeParse(parsed);
      if (!checked.success) {
        unknown = true;
        salvage(parsed);
      } else {
        const value = checked.data;
        for (const path of value.filenames) add(path);
        if (
          value.numFiles > 100 ||
          value.numFiles !== value.filenames.length ||
          new Set(value.filenames).size !== value.filenames.length ||
          value.truncated ||
          value.countIsComplete === false ||
          (value.totalMatches !== undefined && value.totalMatches !== value.numFiles) ||
          (value.countIsComplete === true && value.totalMatches === undefined)
        )
          unknown = true;
      }
    } else if ((context?.backendId ?? "claude") === "claude" && tool === "Grep") {
      const checked = grepOutput.safeParse(parsed),
        mode = context?.outputMode;
      if (!checked.success || !["files_with_matches", "content", "count"].includes(mode ?? "")) {
        unknown = true;
        salvage(parsed, mode);
        if (
          parsed &&
          typeof parsed === "object" &&
          "mode" in parsed &&
          typeof parsed.mode === "string"
        )
          salvage(parsed, parsed.mode);
      } else {
        const value = checked.data;
        for (const path of value.filenames) add(path);
        if (value.mode !== undefined && value.mode !== mode) salvage(value, value.mode);
        // Installed CLI 2.1.293, embedded `lno` Grep construction:
        // @anthropic-ai/claude-agent-sdk-linux-x64/claude:1464467-1464477
        // (content return at byte 0xcb4ffdf, count return at 0xcb50202).
        // Content always reports numFiles=0/filenames=[]; count reports all
        // matching files and match totals but leaves filenames empty. `lno`
        // preserves both ':' match and '-' context separators from `pno`.
        // `cDe` reports appliedLimit only when it omitted additional rows.
        const lines =
          mode === "files_with_matches"
            ? value.filenames.length
            : value.content
              ? value.content.split("\n").length
              : 0;
        const total =
          mode === "content"
            ? value.totalLines
            : mode === "count"
              ? value.numFiles
              : value.totalFiles;
        const limits = [value.appliedLimit ?? 0, context?.limit ?? 250];
        if (
          (value.mode !== undefined && value.mode !== mode) ||
          new Set(value.filenames).size !== value.filenames.length ||
          value.appliedLimit !== undefined ||
          (value.appliedOffset ?? 0) > 0 ||
          (context?.offset ?? 0) > 0 ||
          limits.some(
            (limit) => limit > 0 && (lines > limit || (lines === limit && total === undefined)),
          )
        )
          unknown = true;
        if (mode === "files_with_matches") {
          if (
            value.numFiles !== value.filenames.length ||
            (value.totalFiles !== undefined && value.totalFiles !== value.numFiles) ||
            value.numLines !== undefined ||
            value.totalLines !== undefined ||
            (value.numMatches !== undefined && value.numMatches !== value.numFiles)
          )
            unknown = true;
          if (value.content !== undefined && value.content !== "") {
            unknown = true;
            salvage(value, value.mode === "count" ? "count" : "content");
          }
        } else if (mode === "content") {
          if (
            value.content === undefined ||
            value.numFiles !== 0 ||
            value.filenames.length !== 0 ||
            value.numLines !== lines ||
            value.totalLines !== lines ||
            value.numMatches !== undefined ||
            value.totalFiles !== undefined
          )
            unknown = true;
          if (value.content) {
            const unverifiedSearchPath = Boolean(
              context?.explicitPath && !context?.directoryVerified,
            );
            if (unverifiedSearchPath) unknown = true;
            content(value.content, context?.lineNumbers !== false, !unverifiedSearchPath);
            if (contentPaths.size === 0) unknown = true;
          }
        } else {
          let matches = 0;
          if (
            value.content === undefined ||
            value.filenames.length !== 0 ||
            value.numLines !== undefined ||
            value.totalLines !== undefined
          )
            unknown = true;
          const countLines = value.content ? value.content.split("\n") : [];
          const countPrefixes: string[][] = [];
          for (const line of countLines) {
            const split = /:([1-9][0-9]*)$/.exec(line);
            if (split) {
              const path = line.slice(0, split.index);
              countPrefixes.push([path]);
              if (contentPaths.has(path)) unknown = true;
              contentPaths.add(path);
              add(path);
              matches += Number(split[1]);
              if (!Number.isSafeInteger(matches)) unknown = true;
            } else {
              countPrefixes.push([]);
              unknown = true;
            }
          }
          if (countLines.length >= 2) inspectJoined(countLines, countPrefixes, false);
          if (
            value.numFiles !== contentPaths.size ||
            value.numMatches !== matches ||
            (value.totalFiles !== undefined && value.totalFiles !== value.numFiles)
          )
            unknown = true;
        }
      }
    } else unknown = true;
  } catch {
    unknown = true;
  }
  if (unknown) {
    if (result.length === 256) result.pop();
    result.push({
      source: "legacy_unknown",
      detector: "tool_search_output",
      key: "unknown_remainder",
    });
  }
  return result;
}

/** Retain only validated format selectors, never raw input. */
export function searchOutputContext(
  tool: string,
  input: unknown,
  backendId = tool === "grep" ? "pi" : "claude",
): SearchOutputContext {
  if (tool !== "Grep") return { backendId };
  const value = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const contextValid = ["-A", "-B", "-C", "context"].every(
    (key) =>
      value[key] === undefined ||
      (typeof value[key] === "number" &&
        Number.isSafeInteger(value[key]) &&
        (value[key] as number) >= 0),
  );
  const contextRows = ["-A", "-B", "-C", "context"].some(
    (key) => typeof value[key] === "number" && (value[key] as number) > 0,
  );
  const mode = value.output_mode === undefined ? "files_with_matches" : value.output_mode,
    numbers = value["-n"] === undefined ? true : value["-n"],
    offset = value.offset === undefined ? 0 : value.offset,
    limit = value.head_limit === undefined ? 250 : value.head_limit,
    rawPath = value.path,
    explicitPath =
      rawPath !== undefined &&
      rawPath !== "" &&
      (typeof rawPath !== "string" ||
        rawPath.includes("\0") ||
        rawPath.startsWith("/") ||
        rawPath.split("/").some((segment) => segment !== "" && segment !== "."));
  return {
    backendId,
    outputMode:
      contextValid &&
      typeof mode === "string" &&
      ["content", "files_with_matches", "count"].includes(mode) &&
      typeof numbers === "boolean" &&
      Number.isSafeInteger(offset) &&
      Number(offset) >= 0 &&
      Number.isSafeInteger(limit) &&
      Number(limit) >= 0
        ? mode
        : "unknown",
    lineNumbers: numbers === true,
    contextRows,
    offset: typeof offset === "number" ? offset : 0,
    limit: typeof limit === "number" ? limit : 250,
    explicitPath,
  };
}
