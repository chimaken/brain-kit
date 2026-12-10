import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { readdir, readFile, stat, realpath } from "node:fs/promises";
import { join, relative, resolve, sep, posix } from "node:path";
import ignore, { type Ignore } from "ignore";
import {
  isWithin,
  resolveContained,
  type ContainmentPolicy,
} from "@schlessera/brain-common/internal/safe-path";
import {
  BRAIN_SCRATCH_DIR,
  BRAIN_WORKSPACES_DIR,
} from "@schlessera/brain-common/internal/worker-areas";
import type { FileEntry, FileContentKind } from "@schlessera/brain-ui-sdk/protocol";
import { FILE_SIZE_CAP_BYTES } from "@schlessera/brain-ui-sdk/protocol";

const HARD_EXCLUDE_DIRS = new Set([".git", "node_modules"]);
const HARD_EXCLUDE_FILE_PATTERNS = [/\.db$/i, /\.db-wal$/i, /\.db-shm$/i];
// Build / dependency manifests that aren't browseable content. Matched by
// exact name (case-insensitive) at any depth.
const HARD_EXCLUDE_FILE_NAMES = new Set(
  [
    "package.json",
    "package-lock.json",
    "bun.lock",
    "bun.lockb",
    "yarn.lock",
    "pnpm-lock.yaml",
    "skills-lock.json",
  ].map((n) => n.toLowerCase()),
);

export class PathEscapeError extends Error {
  constructor(rel: string) {
    super(`path_escape: ${rel}`);
    this.name = "PathEscapeError";
  }
}

export class NotFoundError extends Error {
  constructor(rel: string) {
    super(`not_found: ${rel}`);
    this.name = "NotFoundError";
  }
}

export class TooLargeError extends Error {
  constructor(public size: number) {
    super(`file_too_large: ${size}`);
    this.name = "TooLargeError";
  }
}

const [BRAIN_AREA, SCRATCH_NAME] = BRAIN_SCRATCH_DIR.split("/");

/**
 * Whether a normalized repo-relative path names `.brain` itself, the scratch
 * area (`BRAIN_SCRATCH_DIR`, `.brain/scratch`) or something in it. Wider than
 * the scratch area on purpose: `.brain` is included, so `safeResolve` follows
 * no link anywhere on a path into scratch and the walker lists no link there.
 */
export function isScratchPath(rel: string): boolean {
  const parts = rel.split("/").filter((part) => part && part !== ".");
  return parts[0] === BRAIN_AREA && (parts.length === 1 || parts[1] === SCRATCH_NAME);
}

/**
 * ui-server's row of the shared resolver (`@schlessera/brain-common/internal/safe-path`,
 * #2506): every existing component, not only the final path, stays inside;
 * a dangling link is refused wherever it points; and a root whose realpath
 * fails refuses everything (#3422), as core and the SDK do.
 */
const SERVER_CONTAINMENT = {
  missingRoot: "refuse",
  danglingLinks: "refuse",
  components: "every",
} as const satisfies ContainmentPolicy;

/**
 * Resolve a repo-relative path to an absolute path, rejecting any escape
 * outside the brain root (including via symlinks).
 *
 * The request is refused before resolving when it is absolute, holds a NUL,
 * `:` or `\\` in a segment, or a `..` segment anywhere, even one whose result
 * would stay inside. The answer is the lexical path under the root's
 * realpath, links as written, not the canonical one. A refusal throws
 * `PathEscapeError`; any other filesystem failure throws as it is.
 */
export async function safeResolve(rel: string, root: string): Promise<string> {
  if (typeof rel !== "string") throw new PathEscapeError(String(rel));
  const requestSegments = rel.split("/");
  if (
    rel.startsWith("/") ||
    rel.startsWith("\\") ||
    rel.includes("\0") ||
    requestSegments.some(
      (segment) => segment === ".." || segment.includes(":") || segment.includes("\\"),
    )
  ) {
    throw new PathEscapeError(rel);
  }
  // The scratch area is agent-writable in a hosted worker (#1626), so nothing
  // under `.brain/` is followed through a link: a scratch symlink cannot make
  // the server serve, preview or list another file under a scratch path.
  const policy: ContainmentPolicy = isScratchPath(rel)
    ? {
        ...SERVER_CONTAINMENT,
        refuseLinkAt: (path, absRoot) =>
          isWithin(join(absRoot, BRAIN_AREA!), path, { separator: sep }),
      }
    : SERVER_CONTAINMENT;
  const result = await resolveContained(root, rel, policy);
  if (result.ok) return result.lexical;
  if (result.reason === "error") throw result.error;
  throw new PathEscapeError(rel);
}

/**
 * A file's bytes, read through descriptors that never follow a link (#1626).
 * A hosted agent writes scratch and workspaces while the reader fetches its
 * links, so a check by path followed by an open by path could serve whatever
 * a symlink swapped in meanwhile points at. Each directory from the brain root
 * down is opened with `O_NOFOLLOW | O_DIRECTORY` through the previous one, the
 * file with `O_NOFOLLOW | O_NONBLOCK`, and size and bytes come from that one
 * descriptor. `null` off Linux, where no worker writes scratch and the path
 * checks in `safeResolve` stand.
 */
export function readAnchoredSnapshot(
  abs: string,
  absRoot: string,
  rel: string,
  maxBytes = FILE_SIZE_CAP_BYTES,
): { bytes: Uint8Array<ArrayBuffer>; size: number; mtimeMs: number } | null {
  if (process.platform !== "linux") return null;
  const segments = relative(absRoot, abs).split(sep).filter(Boolean);
  const name = segments.pop();
  if (!name) throw new NotFoundError(rel);
  const fail = (err: unknown): never => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw new PathEscapeError(rel);
    throw new NotFoundError(rel);
  };
  let dir: number;
  try {
    dir = openSync(absRoot, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (err) {
    return fail(err);
  }
  try {
    for (const segment of segments) {
      let next: number;
      try {
        next = openSync(
          `/proc/self/fd/${dir}/${segment}`,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
      } catch (err) {
        return fail(err);
      }
      closeSync(dir);
      dir = next;
    }
    let fd: number;
    try {
      fd = openSync(
        `/proc/self/fd/${dir}/${name}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (err) {
      return fail(err);
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) throw new NotFoundError(rel);
      if (info.size > maxBytes) throw new TooLargeError(info.size);
      const bytes = new Uint8Array(info.size);
      let read = 0;
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, read);
        if (n === 0) break;
        read += n;
      }
      return { bytes: bytes.subarray(0, read), size: read, mtimeMs: info.mtimeMs };
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(dir);
  }
}

/** The canonical brain root `safeResolve` resolves against. */
async function canonicalRoot(root: string): Promise<string> {
  try {
    return await realpath(resolve(root));
  } catch {
    return resolve(root);
  }
}

/** Directories a hosted agent can write (#1626): `.brain/scratch` and `workspaces`. */
const AGENT_WRITABLE = [BRAIN_SCRATCH_DIR, BRAIN_WORKSPACES_DIR];

/**
 * When the requested path or the file it resolves to lies in an
 * agent-writable area, the file's bytes read from its resolved path through
 * `readAnchoredSnapshot`: a link swapped in after the checks fails the read
 * instead of redirecting it. Links the brain already holds still resolve, as
 * `safeResolve` allowed them. `null` for any other file, which no agent can
 * change, and off Linux.
 */
async function areaSnapshot(rel: string, abs: string, root: string) {
  if (process.platform !== "linux") return null;
  const absRoot = await canonicalRoot(root);
  const inArea = (path: string) =>
    AGENT_WRITABLE.some((area) => isWithin(join(absRoot, area), path, { separator: sep }));
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    throw new NotFoundError(rel);
  }
  if (!inArea(abs) && !inArea(real) && !isScratchPath(rel)) return null;
  if (!isWithin(absRoot, real, { separator: sep })) throw new PathEscapeError(rel);
  return { real, ...readAnchoredSnapshot(real, absRoot, rel)! };
}

/** The ignore parser consumes only these captured data bytes; it executes no repository code. */
function loadIgnore(root: string): Ignore {
  const matcher = ignore();
  const canonical = realpathSync(root);
  try {
    const snapshot = readAnchoredSnapshot(join(canonical, ".gitignore"), canonical, ".gitignore");
    if (snapshot) matcher.add(Buffer.from(snapshot.bytes).toString("utf8"));
    return matcher;
  } catch (error) {
    if (error instanceof NotFoundError) return matcher;
    throw error;
  }
}

function isHardExcluded(name: string, isDir: boolean): boolean {
  // Hide all dotfiles and dot-directories — they are tooling/config noise
  // (.git, .gitignore, .agents, .claude, .brain-ui, etc.) that the user
  // doesn't want to navigate as content.
  if (name.startsWith(".")) return true;
  if (isDir) return HARD_EXCLUDE_DIRS.has(name);
  if (HARD_EXCLUDE_FILE_NAMES.has(name.toLowerCase())) return true;
  return HARD_EXCLUDE_FILE_PATTERNS.some((re) => re.test(name));
}

/**
 * Whether a brain-relative path names content the file browser shows: no
 * dot segment, no tooling directory, no database or lockfile. The handoff
 * (#61) offers a reference to the destination only on these terms.
 */
export function isBrowseablePath(rel: string): boolean {
  const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
  return (
    parts.length > 0 &&
    parts.every((part, index) => !isHardExcluded(part, index < parts.length - 1))
  );
}

/**
 * List entries of a directory, applying ignore rules.
 * Always excludes: .git, node_modules, *.db*. Then applies .gitignore.
 */
export async function listDirectory(rel: string, root: string): Promise<FileEntry[]> {
  const matcher = loadIgnore(root);
  const abs = await safeResolve(rel, root);
  let s;
  try {
    s = await stat(abs);
  } catch {
    throw new NotFoundError(rel);
  }
  if (!s.isDirectory()) throw new NotFoundError(rel);

  const dirents = await readdir(abs, { withFileTypes: true });

  const entries: FileEntry[] = [];
  for (const d of dirents) {
    const isDir = d.isDirectory();
    const isFile = d.isFile();
    const isSymlink = d.isSymbolicLink();
    if (!isDir && !isFile && !isSymlink) continue;
    if (isHardExcluded(d.name, isDir)) continue;

    const relChild = rel ? posix.join(rel, d.name) : d.name;
    // ignore expects trailing slash on dirs to match dir-only rules
    const matchPath = isDir ? `${relChild}/` : relChild;
    if (matcher.ignores(matchPath)) continue;
    // A scratch listing shows no link: safeResolve would refuse to open it.
    if (isSymlink && isScratchPath(relChild)) continue;

    let childStat;
    try {
      childStat = await stat(join(abs, d.name));
    } catch {
      continue; // broken symlink
    }
    // Resolve symlinks: drop ones that escape the root
    if (isSymlink) {
      try {
        const real = await realpath(join(abs, d.name));
        const absRoot = resolve(root);
        if (!isWithin(absRoot, real, { separator: sep })) continue;
      } catch {
        continue;
      }
    }

    entries.push({
      name: d.name,
      path: relChild,
      type: childStat.isDirectory() ? "dir" : "file",
      size: childStat.isFile() ? childStat.size : undefined,
      mtime: Math.floor(childStat.mtimeMs),
    });
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return entries;
}

const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx"]);
const HTML_EXT = new Set([".html", ".htm"]);
const KNOWN_TEXT_EXT = new Set([
  ".txt",
  ".text",
  ".log",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".cjs",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cc",
  ".cs",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".sql",
  ".env",
  ".ini",
  ".conf",
  ".cfg",
  ".gitignore",
  ".gitattributes",
  ".editorconfig",
  ".prettierrc",
  ".dockerfile",
  ".lock",
]);
// Binary by definition, whatever their first bytes look like. A PDF written
// uncompressed is plain ASCII, and sniffing it as text would show its source
// instead of its pages.
const KNOWN_BINARY_EXT = new Set([".svg", ".pdf", ".mp3", ".wav", ".mp4", ".webm"]);

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i < 0) return "";
  return name.slice(i).toLowerCase();
}

export function classifyKind(name: string, bytes?: Buffer): FileContentKind {
  const ext = extOf(name);
  if (MARKDOWN_EXT.has(ext)) return "markdown";
  if (HTML_EXT.has(ext)) return "html";
  if (KNOWN_TEXT_EXT.has(ext)) return "text";
  if (KNOWN_BINARY_EXT.has(ext)) return "binary";
  // Bare names like "Dockerfile", "Makefile", "LICENSE", "README"
  const base = name.toLowerCase();
  if (
    [
      "dockerfile",
      "makefile",
      "license",
      "licence",
      "readme",
      "changelog",
      "authors",
      "contributors",
      "notice",
    ].includes(base)
  ) {
    return "text";
  }
  // Fall back to byte sniff: a buffer is "text" if no NUL byte in first 4KB and decodes as UTF-8.
  if (bytes) {
    const slice = bytes.subarray(0, Math.min(bytes.length, 4096));
    if (slice.includes(0)) return "binary";
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(slice);
      return "text";
    } catch {
      return "binary";
    }
  }
  return "binary";
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function mimeFor(name: string, kind: FileContentKind): string {
  const ext = extOf(name);
  if (MIME_BY_EXT[ext]) return MIME_BY_EXT[ext];
  if (kind === "markdown") return "text/markdown; charset=utf-8";
  if (kind === "html") return "text/html; charset=utf-8";
  if (kind === "text") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

interface FileContent {
  kind: FileContentKind;
  size: number;
  mtime: number;
  mime: string;
  content?: string;
}

export async function readFileContent(rel: string, root: string): Promise<FileContent> {
  const abs = await safeResolve(rel, root);
  const snapshot = await areaSnapshot(rel, abs, root);
  let s: { size: number; mtimeMs: number; isFile(): boolean };
  if (snapshot) s = { size: snapshot.size, mtimeMs: snapshot.mtimeMs, isFile: () => true };
  else {
    try {
      s = await stat(abs);
    } catch {
      throw new NotFoundError(rel);
    }
  }
  if (!s.isFile()) throw new NotFoundError(rel);
  if (s.size > FILE_SIZE_CAP_BYTES) throw new TooLargeError(s.size);

  const ext = extOf(abs);
  const presumed: FileContentKind | null = MARKDOWN_EXT.has(ext)
    ? "markdown"
    : HTML_EXT.has(ext)
      ? "html"
      : KNOWN_TEXT_EXT.has(ext)
        ? "text"
        : null;

  if (presumed) {
    const content = snapshot
      ? Buffer.from(snapshot.bytes).toString("utf8")
      : await readFile(abs, "utf8");
    return {
      kind: presumed,
      size: s.size,
      mtime: Math.floor(s.mtimeMs),
      mime: mimeFor(rel, presumed),
      content,
    };
  }

  const buf = snapshot ? Buffer.from(snapshot.bytes) : await readFile(abs);
  const kind = classifyKind(abs, buf);
  if (kind === "text" || kind === "markdown" || kind === "html") {
    return {
      kind,
      size: s.size,
      mtime: Math.floor(s.mtimeMs),
      mime: mimeFor(rel, kind),
      content: buf.toString("utf8"),
    };
  }
  return {
    kind: "binary",
    size: s.size,
    mtime: Math.floor(s.mtimeMs),
    mime: mimeFor(rel, "binary"),
  };
}

/**
 * Stream raw bytes of a file (for image/binary preview).
 * Returns the absolute path; caller uses Bun.file() to stream, or `bytes`
 * when present (a snapshot of a file in an agent-writable area, never
 * reopened by path).
 */
export async function resolveForRaw(
  rel: string,
  root: string,
): Promise<{
  abs: string;
  size: number;
  mime: string;
  kind: FileContentKind;
  bytes?: Uint8Array<ArrayBuffer>;
}> {
  const abs = await safeResolve(rel, root);
  // A file in an agent-writable area is served from a snapshot read without following links; see areaSnapshot.
  const snapshot = await areaSnapshot(rel, abs, root);
  if (snapshot) {
    const kind = classifyKind(snapshot.real);
    return { abs, size: snapshot.size, mime: mimeFor(rel, kind), kind, bytes: snapshot.bytes };
  }
  let s;
  try {
    s = await stat(abs);
  } catch {
    throw new NotFoundError(rel);
  }
  if (!s.isFile()) throw new NotFoundError(rel);
  if (s.size > FILE_SIZE_CAP_BYTES) throw new TooLargeError(s.size);
  const kind = classifyKind(abs);
  return { abs, size: s.size, mime: mimeFor(rel, kind), kind };
}

/**
 * Walk the brain repo and build a slug -> repo-relative-path map for all
 * markdown files (.md / .markdown / .mdx), respecting the same ignore
 * rules as listDirectory. Slug = basename without extension, lowercase.
 *
 * If two files share a slug (rare), the first one encountered wins —
 * deterministic given the sorted directory traversal.
 */
export async function buildWikilinkMap(root: string): Promise<Record<string, string>> {
  const matcher = await loadIgnore(root);
  const out: Record<string, string> = Object.create(null);
  const visited = new Set<string>();

  async function walk(rel: string): Promise<void> {
    const abs = await safeResolve(rel, root);
    let dirents;
    try {
      const canonical = await realpath(abs);
      if (visited.has(canonical)) return;
      visited.add(canonical);
      dirents = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    // Sort for deterministic precedence
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const isDir = d.isDirectory();
      const isFile = d.isFile();
      const isSymlink = d.isSymbolicLink();
      if (!isDir && !isFile && !isSymlink) continue;
      if (isHardExcluded(d.name, isDir)) continue;
      const relChild = rel ? posix.join(rel, d.name) : d.name;
      const matchPath = isDir ? `${relChild}/` : relChild;
      if (matcher.ignores(matchPath)) continue;

      // The directory entry already says what it is; only a symlink needs its target's type.
      let isDirectory = isDir;
      if (isSymlink) {
        try {
          isDirectory = (await stat(join(abs, d.name))).isDirectory();
          const real = await realpath(join(abs, d.name));
          const absRoot = resolve(root);
          if (!isWithin(absRoot, real, { separator: sep })) continue;
        } catch {
          continue;
        }
      }

      if (isDirectory) {
        try {
          await walk(relChild);
        } catch (err) {
          // Directory names come from readdir rather than an external request.
          // Keep request-facing validation strict, but skip a discovered path
          // that safeResolve rejects instead of discarding the whole map.
          if (!(err instanceof PathEscapeError)) throw err;
        }
        continue;
      }
      const lower = d.name.toLowerCase();
      const dot = lower.lastIndexOf(".");
      const ext = dot >= 0 ? lower.slice(dot) : "";
      if (ext !== ".md" && ext !== ".markdown" && ext !== ".mdx") continue;
      const slug = lower.slice(0, dot);
      if (slug && !out[slug]) out[slug] = relChild;
    }
  }

  await walk("");
  return out;
}

/**
 * Return ancestor directories of a path, root-first (excluding root and the path itself).
 *   resolve("a/b/c.md") -> { ancestors: ["a", "a/b"], exists, type }
 */
export async function resolveAncestors(
  rel: string,
  root: string,
): Promise<{ ancestors: string[]; exists: boolean; type?: "dir" | "file" }> {
  const normalized = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return { ancestors: [], exists: true, type: "dir" };
  const parts = normalized.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  try {
    const abs = await safeResolve(normalized, root);
    const s = await stat(abs);
    return { ancestors, exists: true, type: s.isDirectory() ? "dir" : "file" };
  } catch {
    return { ancestors, exists: false };
  }
}

// Re-export for callers
