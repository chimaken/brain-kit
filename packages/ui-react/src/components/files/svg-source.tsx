import { useEffect, useState } from "react";
import type { FileContentResponse } from "@schlessera/brain-ui-sdk/protocol";
import { useBrainUiRoot } from "../../root-context.js";
import { FileViewerRaw } from "./file-viewer-raw.js";
import { ViewerFailure, ViewerLoading } from "./file-viewer-frame.js";
import { loadReports, type LoadFailure } from "../../lib/load-failures.js";

/** Why a present file's source failed to load (#5464), once per path and cause until it loads. */
const SVG_REPORTS = loadReports("SVG_SOURCE", "The SVG source");

/** Read source as text from the existing raw route; never insert SVG markup. */
export function SvgSource({ content }: { content: FileContentResponse }) {
  const root = useBrainUiRoot();
  const [source, setSource] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [prevKey, setPrevKey] = useState({ root, content, attempt });
  if (prevKey.root !== root || prevKey.content !== content || prevKey.attempt !== attempt) {
    setPrevKey({ root, content, attempt });
    setSource(null);
    setFailed(false);
  }
  useEffect(() => {
    const request = new AbortController();
    void (async () => {
      // What failed, as far as the request got: no answer until one came.
      let failure: LoadFailure = { kind: "unreachable" };
      try {
        const response = await root.request(
          `${root.apiBase()}/files/content?path=${encodeURIComponent(content.path)}&raw=1`,
          { signal: request.signal },
        );
        failure = response.ok
          ? { kind: "unreadable" }
          : { kind: "status", status: response.status };
        if (!response.ok) throw Error("Source unavailable");
        const text = await response.text();
        if (request.signal.aborted) return;
        setSource(text);
        SVG_REPORTS.loaded(root, content.path);
      } catch {
        if (request.signal.aborted) return;
        // The file store owns missing/expired/access states, just as for a
        // failed image preview. A present file permits one manual retry,
        // and only that failure, drawn here, is reported here.
        const available = await root.stores.file.getState().checkPreview(content);
        if (request.signal.aborted || !available) return;
        setFailed(true);
        SVG_REPORTS.failed(root, content.path, failure);
      }
    })();
    return () => request.abort();
  }, [root, content, attempt]);
  if (failed)
    return <ViewerFailure failure={{ kind: "unknown" }} onRetry={() => setAttempt((n) => n + 1)} />;
  if (source === null) return <ViewerLoading />;
  return <FileViewerRaw content={source} fileName={content.path} />;
}
