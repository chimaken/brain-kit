import type { BrainUiRoot } from "../../root.js";
import type { FileState } from "../../stores/file-state.js";
import { useLayoutEffect, useRef, useState } from "react";
import { focusFileEntryHeading } from "../../lib/file-entry-focus.js";
import { useFileStore } from "../../stores/file-store.js";
import {
  useContentRendererDeclarations,
  ContentRendererSurface,
  ContentRendererView,
  rendererForPath,
} from "../content-renderer.js";
import { FileViewerMarkdown } from "./file-viewer-markdown.js";
import { FileViewerHtml } from "./file-viewer-html.js";
import { SvgSource } from "./svg-source.js";
import { FileViewerRaw } from "./file-viewer-raw.js";
import { FileViewerBinary } from "./file-viewer-binary.js";
import { ShareMenu, type ShareOption } from "../share/share-menu.js";
import { useBrainUiRoot } from "../../root-context.js";
import { fetchAsFile, shareFile, renderAndShare } from "../../lib/share.js";
import { splitFrontmatter } from "../../lib/frontmatter.js";
import { stripMarkdown } from "../../lib/strip-markdown.js";
import { isMermaidPath } from "../../lib/mermaid.js";
import { preRenderBrowserFences } from "../../lib/content-renderer-share.js";
import { buildDiagramShareOptions } from "../chat/mermaid-share.js";
import { buildImageShareOptions } from "../images/image-share.js";
import type { FileContentResponse } from "@schlessera/brain-ui-sdk/protocol";
import {
  ViewerEmpty,
  ViewerFailure,
  ViewerExpired,
  ViewerLoading,
  ViewerToolbar,
} from "./file-viewer-frame.js";
import { UntrustedMarksScope, useUntrustedToolbar } from "./untrusted-marks.js";

/**
 * The container (S7): reads the file store, builds the share options (they
 * need the root) and picks the body renderer; the frame around it is
 * `file-viewer-frame.tsx`, rendered from props.
 */
export function FileViewer() {
  return (
    <UntrustedMarksScope>
      <FileViewerContent />
    </UntrustedMarksScope>
  );
}

function FileViewerContent() {
  const root = useBrainUiRoot();
  const declarations = useContentRendererDeclarations();
  const viewer = useRef<HTMLDivElement>(null);
  const currentPath = useFileStore((s) => s.currentPath);
  const content = useFileStore((s) => s.currentContent);
  const loading = useFileStore((s) => s.contentLoading);
  const error = useFileStore((s) => s.contentError);
  const failure = useFileStore((s) => s.contentFailure);
  const retry = useFileStore((s) => s.retryFile);
  const expired = useFileStore((s) => s.contentExpired);
  const viewMode = useFileStore((s) => s.viewMode);
  const setViewMode = useFileStore((s) => s.setViewMode);
  const setTreeExpanded = useFileStore((s) => s.setTreeExpanded);
  useLayoutEffect(() => {
    focusFileEntryHeading(
      root,
      viewer.current?.querySelector<HTMLElement>("[data-file-title]") ?? null,
    );
  });

  if (!currentPath) return <ViewerEmpty />;

  const fileName = currentPath.split("/").pop() ?? currentPath;
  const previewAvailable =
    content?.kind === "markdown" ||
    content?.kind === "html" ||
    (content?.kind === "binary" && content.mime === "image/svg+xml") ||
    (content?.kind === "text" &&
      (rendererForPath(content.path) !== null ||
        declarations.some((entry) =>
          entry.extensions?.some((extension) =>
            content.path.toLowerCase().endsWith(extension.toLowerCase()),
          ),
        )));

  return (
    <div ref={viewer} className="flex h-full min-w-0 flex-col">
      <Toolbar
        fileName={fileName}
        fullPath={currentPath}
        size={content?.size}
        viewMode={viewMode}
        setViewMode={setViewMode}
        previewAvailable={previewAvailable}
        content={content ?? null}
        // The mark applies to a file this view loaded: none on a failure, a forbidden or a missing file.
        markLoaded={!loading && !error && !expired && content?.path === currentPath}
        focusTitle={() =>
          viewer.current
            ?.querySelector<HTMLElement>("[data-file-title]")
            ?.focus({ preventScroll: true })
        }
        onRevealInTree={() => setTreeExpanded(true)}
      />

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        File status:{" "}
        {loading
          ? "Loading file"
          : expired
            ? "This file has expired"
            : (error ?? (content ? "File loaded" : ""))}
      </span>
      <div className="min-h-0 flex-1 overflow-auto">
        {loading && <ViewerLoading />}
        {error && (
          <ViewerFailure
            failure={failure ?? { kind: "unknown" }}
            onRetry={() => {
              viewer.current
                ?.querySelector<HTMLElement>("[data-file-title]")
                ?.focus({ preventScroll: true });
              void retry();
            }}
          />
        )}
        {expired && <ViewerExpired />}
        {!loading && !error && !expired && content && (
          <ViewerBody content={content} viewMode={viewMode} />
        )}
      </div>
    </div>
  );
}

function ViewerBody({
  content,
  viewMode,
}: {
  content: NonNullable<FileState["currentContent"]>;
  viewMode: "preview" | "raw";
}) {
  const root = useBrainUiRoot();
  const declarations = useContentRendererDeclarations();
  if (content.kind === "binary") {
    if (viewMode === "raw" && content.mime === "image/svg+xml")
      return <SvgSource key={`${content.path}@${content.mtime}`} content={content} />;
    return (
      <FileViewerBinary
        content={content}
        onCheckFailure={() => root.stores.file.getState().checkPreview(content)}
      />
    );
  }
  if (
    viewMode === "preview" &&
    (rendererForPath(content.path) ||
      declarations.some((entry) =>
        entry.extensions?.some((extension) =>
          content.path.toLowerCase().endsWith(extension.toLowerCase()),
        ),
      ))
  ) {
    return (
      <ContentRendererSurface.Provider value={{ mode: "file", path: content.path }}>
        <ContentRendererView
          path={content.path}
          source={content.content ?? ""}
          fallback={<FileViewerRaw content={content.content ?? ""} fileName={content.path} />}
        />
      </ContentRendererSurface.Provider>
    );
  }
  if (viewMode === "raw" || (content.kind !== "markdown" && content.kind !== "html")) {
    return <FileViewerRaw content={content.content ?? ""} fileName={content.path} />;
  }
  if (content.kind === "markdown") {
    return (
      <ContentRendererSurface.Provider value={{ mode: "file", path: content.path }}>
        <FileViewerMarkdown content={content.content ?? ""} />
      </ContentRendererSurface.Provider>
    );
  }
  return (
    <FileViewerHtml
      key={`${content.path}@${content.mtime}`}
      src={htmlPreviewUrl(root, content.path)}
      onCheck={() => {
        void root.stores.file.getState().checkPreview(content, true);
      }}
    />
  );
}

/** The sandboxed, script-running HTML route (#1084), for the iframe and a new tab. */
export function htmlPreviewUrl(root: BrainUiRoot, path: string): string {
  return `${root.apiBase()}/files/html?path=${encodeURIComponent(path)}`;
}

function Toolbar({
  fileName,
  fullPath,
  size,
  viewMode,
  setViewMode,
  previewAvailable,
  content,
  markLoaded,
  focusTitle,
  onRevealInTree,
}: {
  fileName: string;
  fullPath: string;
  size?: number;
  viewMode: "preview" | "raw";
  setViewMode: (m: "preview" | "raw") => void;
  previewAvailable: boolean;
  content: FileContentResponse | null;
  markLoaded: boolean;
  focusTitle: () => void;
  onRevealInTree: () => void;
}) {
  const root = useBrainUiRoot();
  const [copied, setCopied] = useState(false);
  const untrusted = useUntrustedToolbar(fullPath, markLoaded, fileName, focusTitle);
  const shareOptions = content ? buildFileShareOptions(root, content, fileName) : [];
  return (
    <ViewerToolbar
      fileName={fileName}
      fullPath={fullPath}
      size={size}
      mode={viewMode}
      previewAvailable={previewAvailable}
      copied={copied}
      share={shareOptions.length > 0 ? <ShareMenu options={shareOptions} title="Share" /> : null}
      openInTab={content?.kind === "html" ? htmlPreviewUrl(root, content.path) : undefined}
      untrusted={untrusted.control}
      untrustedCue={untrusted.cue}
      onMode={setViewMode}
      onCopyPath={() => {
        navigator.clipboard.writeText(fullPath);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      onReveal={onRevealInTree}
    />
  );
}

function buildFileShareOptions(
  root: BrainUiRoot,
  content: FileContentResponse,
  fileName: string,
): ShareOption[] {
  const rawUrl = `${root.apiBase()}/files/content?path=${encodeURIComponent(content.path)}&raw=1`;

  if (content.kind === "binary") {
    // An image gets both: the original bytes, and a lighter re-encode for
    // messaging. The original is first, and nothing is downgraded unasked.
    if (content.mime?.startsWith("image/")) {
      return buildImageShareOptions(root, rawUrl, fileName, {
        mime: content.mime,
        bytes: content.size,
      });
    }
    // A PDF ships as-is: there is no client-side recompression for one.
    if (content.mime === "application/pdf") {
      return [
        {
          id: "file",
          label: "Share file",
          run: async () => {
            const file = await fetchAsFile(root, rawUrl, fileName, content.mime);
            return shareFile(file, { title: fileName });
          },
        },
      ];
    }
    // Non-previewable binary: no share menu (user can still use Download link).
    return [];
  }

  if (content.kind === "markdown") {
    const md = content.content ?? "";
    const { body } = splitFrontmatter(md);
    return [
      {
        id: "md-file",
        label: "Share as .md file",
        hint: "Original markdown source",
        run: async () => {
          const file = new File([md], fileName.endsWith(".md") ? fileName : `${fileName}.md`, {
            type: "text/markdown",
          });
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "md-text",
        label: "Share body as plain text",
        hint: "Frontmatter dropped, markdown stripped",
        run: async () => {
          const file = new File([stripMarkdown(body)], `${baseName(fileName)}.txt`, {
            type: "text/plain",
          });
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "md-png",
        label: "Share as image",
        hint: "Rendered PNG snapshot",
        run: async () =>
          renderAndShare(root, {
            // The render page runs without JavaScript — mermaid fences are
            // pre-rendered to inline SVG on the client.
            content: await preRenderBrowserFences(body),
            contentType: "markdown",
            format: "png",
            filename: baseName(fileName),
            title: fileName,
          }),
      },
      {
        id: "md-pdf",
        label: "Share as PDF",
        hint: "Vector PDF, A4",
        run: async () =>
          renderAndShare(root, {
            content: await preRenderBrowserFences(body),
            contentType: "markdown",
            format: "pdf",
            filename: baseName(fileName),
            title: fileName,
          }),
      },
    ];
  }

  if (content.kind === "html") {
    const html = content.content ?? "";
    return [
      {
        id: "html-file",
        label: "Share as .html file",
        run: async () => {
          const file = new File(
            [html],
            fileName.endsWith(".html") ? fileName : `${fileName}.html`,
            {
              type: "text/html",
            },
          );
          return shareFile(file, { title: fileName });
        },
      },
      {
        id: "html-png",
        label: "Share as image",
        run: () =>
          renderAndShare(root, {
            content: html,
            contentType: "html",
            format: "png",
            filename: baseName(fileName),
            title: fileName,
          }),
      },
      {
        id: "html-pdf",
        label: "Share as PDF",
        run: () =>
          renderAndShare(root, {
            content: html,
            contentType: "html",
            format: "pdf",
            filename: baseName(fileName),
            title: fileName,
          }),
      },
    ];
  }

  // A standalone .mmd/.mermaid file is a diagram, so it shares like one — the
  // same PNG/PDF/SVG/source set the in-chat diagram offers, plus its source file.
  if (content.kind === "text" && isMermaidPath(content.path)) {
    const source = content.content ?? "";
    return [
      ...buildDiagramShareOptions(root, source, { filename: baseName(fileName) }),
      {
        id: "mmd-file",
        label: "Share source file",
        hint: "Original .mmd source",
        run: async () =>
          shareFile(new File([source], fileName, { type: "text/plain" }), { title: fileName }),
      },
    ];
  }

  // Raw text / unknown: no share for V1 (user limited to previewable types).
  return [];
}

function baseName(name: string): string {
  return name.replace(/\.[a-z0-9]{1,8}$/i, "");
}
