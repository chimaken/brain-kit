import React, { createContext, useContext, useEffect } from "react";
import { ImageOff } from "../icons.js";

import type { BrainUiRoot } from "../../root.js";
import { useBrainUiRoot } from "../../root-context.js";
import { rememberFileEntry } from "../../lib/file-entry-focus.js";
import { ZoomableImage } from "../images/zoomable-image.js";
import {
  isInternalRepoDir,
  isInternalRepoPath,
  scratchPath,
  useFileStore,
} from "../../stores/file-store.js";
import { useUIStore } from "../../stores/ui-store.js";

/**
 * Turn a markdown image source into something the browser can actually load.
 *
 * Anything already absolute — a `data:` URI, an http(s) URL, or a path that is
 * already an API route — passes through. A repo-relative path is rewritten to
 * the files endpoint, which is where brain content is served from.
 */
export function repoImageSrc(src: string, root: BrainUiRoot): string {
  const trimmed = src.trim();
  if (!trimmed) return src;
  if (/^(data:|blob:|https?:\/\/)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("/api/")) return root.backendUrl(trimmed);
  const rel = trimmed.replace(/^\.\//, "").replace(/^\/+/, "");
  return `${root.apiBase()}/files/content?path=${encodeURIComponent(rel)}&raw=1`;
}
/**
 * Whether a scratch reference's file is gone (#1657). Anything outside the
 * scratch area answers false without asking the server. A scratch file is
 * checked once per store; until the answer arrives, and whenever the check
 * cannot tell, the reference keeps its ordinary form.
 */
function useScratchExpired(path: string | undefined): boolean {
  const scratch = scratchPath(path);
  const status = useFileStore((s) => (scratch ? s.scratchFiles[scratch] : undefined));
  const check = useFileStore((s) => s.checkScratchFile);
  useEffect(() => {
    if (scratch && !status) void check(scratch);
  }, [scratch, status, check]);
  return status === "expired";
}

/**
 * True inside an expired link. An image there is drawn as a plain picture:
 * the zoom control would be a live control inside a link marked unavailable.
 */
const InsideExpiredLink = createContext(false);

/**
 * A link whose scratch file has been cleared (#1657). The words stay, as
 * inert text, followed by a muted "expired": nothing to click that would
 * only open an error. It keeps the link role, marked unavailable, so a screen
 * reader still meets it as the link it was, named with the label.
 */
function ExpiredFileLink({
  path,
  children,
  style,
}: {
  path: string;
  children?: React.ReactNode;
  style?: React.CSSProperties;
}) {
  return (
    <span
      role="link"
      aria-disabled="true"
      className="brain-file-link--expired"
      style={style}
      title="This file is no longer available."
    >
      <span className="brain-file-link-words">
        <InsideExpiredLink.Provider value={true}>{children ?? path}</InsideExpiredLink.Provider>
      </span>
      <span className="brain-expired-label"> expired</span>
    </span>
  );
}

/**
 * An image whose scratch file has been cleared (#1657): a small placeholder
 * in place of a broken picture, with the alt text when there is one and the
 * same muted "expired". It is a `span` because markdown images sit inside
 * paragraphs.
 */
function ExpiredImage({ alt }: { alt?: string }) {
  const words = alt?.trim();
  return (
    <span
      role="img"
      aria-label={`${words || "Image"}, expired`}
      className="brain-expired-image"
      title="This image is no longer available."
    >
      <ImageOff aria-hidden="true" className="brain-expired-image-icon" />
      {words ? <span className="brain-expired-image-alt">{words}</span> : null}
      <span className="brain-expired-label">expired</span>
    </span>
  );
}

/**
 * A markdown image. One under scratch that fails to load is checked; if its
 * file is gone it becomes `ExpiredImage`. A failure for any other reason, and
 * every image outside scratch, keeps the browser's own broken image.
 */
export function MarkdownImage({
  src,
  alt,
  imgProps,
  root,
}: {
  src: string;
  alt?: string;
  imgProps?: Omit<React.ComponentPropsWithoutRef<"img">, "src" | "alt" | "className">;
  root: BrainUiRoot;
}) {
  const scratch = scratchPath(src);
  const expired = useFileStore((s) => (scratch ? s.scratchFiles[scratch] === "expired" : false));
  const check = useFileStore((s) => s.checkScratchFile);
  const inert = useContext(InsideExpiredLink);
  if (expired) return <ExpiredImage alt={alt} />;
  // A load failure can mean a file seen earlier has gone since: ask again.
  const onError = (event: React.SyntheticEvent<HTMLImageElement, Event>) => {
    imgProps?.onError?.(event);
    if (scratch) void check(scratch, { revalidate: true });
  };
  if (inert) {
    return (
      <img
        {...imgProps}
        src={repoImageSrc(src, root)}
        alt={alt ?? ""}
        loading="lazy"
        onError={onError}
        className="my-2 max-w-full rounded"
      />
    );
  }
  return (
    <ZoomableImage
      src={repoImageSrc(src, root)}
      alt={alt}
      className="my-2 max-w-full cursor-zoom-in rounded"
      imgProps={{
        ...imgProps,
        loading: "lazy",
        onError,
      }}
    />
  );
}

/** Click target for a repo-relative file reference. Opens the file panel + viewer. */
export function FileLink({
  path,
  children,
  style,
}: {
  path: string;
  children?: React.ReactNode;
  style?: React.CSSProperties;
}) {
  const root = useBrainUiRoot();
  const openFile = useFileStore((s) => s.openFile);
  const setFilePanelOpen = useUIStore((s) => s.setFilePanelOpen);
  const expired = useScratchExpired(path);
  if (expired)
    return (
      <ExpiredFileLink path={path} style={style}>
        {children}
      </ExpiredFileLink>
    );
  return (
    <a
      href={`#/files/${path}`}
      onClick={(e) => {
        e.preventDefault();
        rememberFileEntry(root, e.currentTarget, e.detail === 0);
        setFilePanelOpen(true);
        void openFile(path);
      }}
      className="brain-file-link"
      style={style}
      title={path}
    >
      {children ?? path}
    </a>
  );
}

/**
 * Resolve an obsidian-style `[[target]]` to a repo-relative path using the
 * wikilink map. Targets containing `/` are treated as paths directly; bare
 * slugs are looked up by basename. An `#anchor` suffix is stripped before
 * lookup.
 */
function resolveWikilinkTarget(raw: string, slugMap: Record<string, string>): string | null {
  const hashIdx = raw.indexOf("#");
  const noAnchor = hashIdx >= 0 ? raw.slice(0, hashIdx).trim() : raw.trim();
  if (!noAnchor) return null;
  if (noAnchor.includes("/")) {
    if (noAnchor.endsWith("/")) return null;
    return /\.[a-z0-9]{1,8}$/i.test(noAnchor) ? noAnchor : `${noAnchor}.md`;
  }
  return slugMap[noAnchor.toLowerCase()] ?? null;
}

/** Click target for `[[slug]]` / `[[slug|Label]]`. */
export function WikiLink({ target, label }: { target: string; label?: string }) {
  const root = useBrainUiRoot();
  const slugMap = useFileStore((s) => s.wikilinkMap);
  const loaded = useFileStore((s) => s.wikilinkLoaded);
  const openFile = useFileStore((s) => s.openFile);
  const setFilePanelOpen = useUIStore((s) => s.setFilePanelOpen);

  const resolved = resolveWikilinkTarget(target, slugMap);
  const display = label ?? target;

  if (!resolved) {
    return (
      <span
        className="brain-wiki-link brain-wiki-link--unresolved"
        title={loaded ? `Unresolved wikilink: ${target}` : "Resolving…"}
      >
        {display}
      </span>
    );
  }

  return (
    <a
      href={`#/files/${resolved}`}
      onClick={(e) => {
        e.preventDefault();
        rememberFileEntry(root, e.currentTarget, e.detail === 0);
        setFilePanelOpen(true);
        void openFile(resolved);
      }}
      className="brain-file-link brain-wiki-link"
      title={resolved}
    >
      {display}
    </a>
  );
}

/**
 * Click target for a repo-relative directory reference. Opens the file
 * panel, expands the tree down to the directory, and highlights it so
 * the user sees its contents.
 */
export function DirLink({ path, children }: { path: string; children?: React.ReactNode }) {
  const openDir = useFileStore((s) => s.openDir);
  const setFilePanelOpen = useUIStore((s) => s.setFilePanelOpen);
  const trimmed = path.replace(/\/+$/, "");
  const display = `${trimmed}/`;
  return (
    <a
      href={`#/files/${display}`}
      onClick={(e) => {
        e.preventDefault();
        setFilePanelOpen(true);
        void openDir(trimmed);
      }}
      className="brain-file-link brain-file-link--dir"
      title={display}
    >
      {children ?? display}
    </a>
  );
}

// Bare-path tokens in prose. Three passes:
//  - files:     "notes/projects/foo.md"           — ends with .ext
//  - dirs:      "notes/projects/post-templates/"  — ends with /
//  - wikilinks: "[[slug]]" or "[[slug|Display]]"  — obsidian-style
// Include a dot-directory and optional ./ in the whole token. A word boundary
// alone starts after the dot in .brain, silently changing the link's target.
// Refuse suffix matches inside traversal, absolute paths, URLs and prose words.
const BARE_FILE_RE =
  /(?<![\w./-])((?:\.\/)?\.?[a-z][a-z0-9_-]*(?:\/[a-z0-9._-]+)+\.[a-z0-9]{1,8})\b/gi;
const BARE_DIR_RE =
  /(?<![\w./-])((?:\.\/)?\.?[a-z][a-z0-9_-]*(?:\/[a-z0-9._-]+)+\/)(?=$|[\s,;:!?)\]])/gi;
const WIKILINK_RE = /\[\[([^\[\]\n|]+?)(?:\|([^\[\]\n]+?))?\]\]/g;

interface PathMatch {
  start: number;
  end: number;
  kind: "file" | "dir" | "wikilink";
  /** For file/dir kinds. */
  path?: string;
  /** Raw target inside the brackets (may include `#anchor`). For wikilink. */
  target?: string;
  /** Display label override (after the pipe). For wikilink. */
  label?: string;
}

export function scanBarePaths(text: string): PathMatch[] {
  const out: PathMatch[] = [];
  BARE_FILE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_FILE_RE.exec(text)) !== null) {
    const path = m[1].replace(/^\.\//, "");
    if (isInternalRepoPath(path)) {
      out.push({
        start: m.index,
        end: BARE_FILE_RE.lastIndex,
        path,
        kind: "file",
      });
    }
  }
  BARE_DIR_RE.lastIndex = 0;
  while ((m = BARE_DIR_RE.exec(text)) !== null) {
    const path = m[1].replace(/^\.\//, "");
    if (isInternalRepoDir(path)) {
      out.push({
        start: m.index,
        end: BARE_DIR_RE.lastIndex,
        path,
        kind: "dir",
      });
    }
  }
  WIKILINK_RE.lastIndex = 0;
  while ((m = WIKILINK_RE.exec(text)) !== null) {
    out.push({
      start: m.index,
      end: WIKILINK_RE.lastIndex,
      kind: "wikilink",
      target: m[1].trim(),
      label: m[2]?.trim(),
    });
  }
  out.sort((a, b) => a.start - b.start);

  // Drop overlapping matches — keep the first (earlier) when ranges collide
  const merged: PathMatch[] = [];
  let cursor = 0;
  for (const cand of out) {
    if (cand.start >= cursor) {
      merged.push(cand);
      cursor = cand.end;
    }
  }
  return merged;
}

export function renderBarePathsInText(text: string): React.ReactNode[] {
  const matches = scanBarePaths(text);
  if (matches.length === 0) return [text];
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const m of matches) {
    if (m.start > last) nodes.push(text.slice(last, m.start));
    if (m.kind === "file" && m.path) {
      nodes.push(
        <FileLink key={`p${key++}`} path={m.path}>
          {text.slice(m.start, m.end)}
        </FileLink>,
      );
    } else if (m.kind === "dir" && m.path) {
      nodes.push(
        <DirLink key={`p${key++}`} path={m.path.replace(/\/+$/, "")}>
          {text.slice(m.start, m.end)}
        </DirLink>,
      );
    } else if (m.kind === "wikilink" && m.target) {
      nodes.push(<WikiLink key={`p${key++}`} target={m.target} label={m.label} />);
    }
    last = m.end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/**
 * Public helper: turn any raw text blob into React nodes with bare-path
 * tokens replaced by FileLink elements. Use this in non-markdown surfaces
 * (tool outputs, streaming logs, plain user text).
 */
export function linkifyPaths(text: string): React.ReactNode {
  if (!text) return text;
  const parts = renderBarePathsInText(text);
  if (parts.length === 1 && typeof parts[0] === "string") return parts[0];
  return <>{parts}</>;
}

/** Shared concrete navigation for bundled diagram nodes and Markdown links. */
export function useWikiLinkNavigation(): {
  resolve(target: string): string | null;
  open(target: string, opener: HTMLElement | SVGElement, keyboard: boolean): boolean;
} {
  const root = useBrainUiRoot();
  const map = useFileStore((s) => s.wikilinkMap);
  const openFile = useFileStore((s) => s.openFile);
  const setFilePanelOpen = useUIStore((s) => s.setFilePanelOpen);
  const resolve = (raw: string) =>
    resolveWikilinkTarget(raw.replace(/^\[\[|\]\]$/g, "").split("|")[0]!, map);
  return {
    resolve,
    open(target, opener, keyboard) {
      const path = resolve(target);
      if (!path) return false;
      const returnTarget =
        opener instanceof HTMLElement ? opener : opener.closest<HTMLElement>("figure");
      if (returnTarget) {
        if (!returnTarget.hasAttribute("tabindex")) returnTarget.tabIndex = -1;
        rememberFileEntry(root, returnTarget, keyboard);
      }
      setFilePanelOpen(true);
      void openFile(path);
      return true;
    },
  };
}
