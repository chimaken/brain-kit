/**
 * Core data types for brain-kit.
 *
 * Document types are config-driven strings validated at runtime against the
 * effective taxonomy (see taxonomy.ts) — not a compile-time union. Status and
 * relevance remain fixed vocabularies: they are part of the frontmatter
 * contract, not the user's taxonomy.
 */

export const VALID_STATUSES = ["active", "archived", "draft"] as const;
export const VALID_RELEVANCES = ["primary", "secondary", "historical"] as const;

export type DocumentType = string;
export type DocumentStatus = (typeof VALID_STATUSES)[number];
export type DocumentRelevance = (typeof VALID_RELEVANCES)[number];

export interface Document {
  id: number;
  path: string;
  title: string;
  type: DocumentType;
  status: DocumentStatus;
  relevance: DocumentRelevance;
  summary: string | null;
  created: string;
  updated: string;
  content: string;
  content_hash: string;
  file_mtime: string | null;
  deadline: string | null;
  next_review: string | null;
  indexed_at: string;
}

export interface Chunk {
  id: number;
  document_id: number;
  chunk_index: number;
  heading: string;
  content: string;
  token_estimate: number;
  context?: string | null;
  /**
   * The chunk's first and last source lines, 1-based in the text the chunker
   * was given (#3683). Null for a chunk holding a piece of a split section,
   * and for a chunk indexed before the lines were recorded.
   */
  start_line?: number | null;
  end_line?: number | null;
}

export interface SearchResult {
  path: string;
  title: string;
  type: string;
  relevance: string;
  status: string;
  summary: string | null;
  tags: string | null;
  updated?: string;
  deadline?: string | null;
  /** The source a generated document is produced from (`generated_from`), or null. */
  generatedFrom?: string | null;
  /** The path of the document that `supersedes` this one, when one does (#412). */
  supersededBy?: string;
  score: number;
  snippet: string;
  chunks?: ChunkMatch[];
}

export interface ChunkMatch {
  /** The document the chunk belongs to (the result's own path). */
  path: string;
  /** The chunk's position in its document, from 0. */
  chunk_index: number;
  /** The heading of the section the chunk comes from; `(intro)` before the first. */
  heading: string;
  content: string;
  /** How well the chunk matches the query: its full-text (BM25) relevance, higher is better. */
  score: number;
}

export interface SearchOptions {
  query?: string;
  mode?: "fts" | "vector" | "hybrid";
  /**
   * `none` keeps the retrieval order; `heuristic` applies the lifecycle
   * factors; `jev` runs the Reranker injected through SearchDeps first, then
   * the lifecycle factors. Unset: BRAIN_RERANK_MODE, else `jev` when a
   * Reranker is injected, else `heuristic`.
   */
  rerank?: "none" | "heuristic" | "jev";
  type?: string;
  tag?: string;
  relevance?: string;
  status?: string;
  includeArchived?: boolean;
  assetsOnly?: boolean;
  limit?: number;
  /** The moment recency reranking is measured from. Defaults to the wall
   * clock; tests and `brain eval` pin it so ranking is reproducible. */
  now?: Date;
  /** Date filters, ISO `YYYY-MM-DD`, every bound inclusive. A deadline
   * filter excludes documents that have no deadline. */
  updatedSince?: string;
  updatedBefore?: string;
  deadlineFrom?: string;
  deadlineTo?: string;
  /** Result order: retrieval score (default), newest `updated` first, or
   * earliest `deadline` first with undated documents last. */
  sort?: SearchSort;
  /** Fill each result's `chunks` with its chunks that match the query, best
   * first. Off by default; a query-less (filter) search gets empty lists. */
  chunks?: boolean;
  /**
   * Restrict every lane to these document paths (`allow`) or away from them
   * (`deny`), exactly as indexed. Internal: `assembleContext` passes its
   * caller's path scope here (#3644) so the candidate pool is drawn from the
   * scope rather than filtered after the limit.
   */
  paths?: { allow?: readonly string[]; deny?: readonly string[] };
}

export const SEARCH_SORTS = ["score", "updated", "deadline"] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

export interface AuditIssue {
  path: string;
  severity: "error" | "warning" | "info";
  category: string;
  message: string;
  suggestion?: string;
  /**
   * On a grouped finding (`todo`, `verify`): how many markers the document
   * carries. A `verify` finding raised by `verification: unverified` alone
   * has 0.
   */
  count?: number;
  /** On a grouped finding: the first three markers, in source order. */
  examples?: string[];
  /** On a `broken-link` finding: the wiki-link target as written. */
  target?: string;
  /**
   * Stable identity key for hygiene ID generation (`{category}|{path}|{evidence}`),
   * independent of human-readable `message` phrasing. Present on core categories
   * that carry structured evidence (`type-mismatch`, `budget`, `past-date`,
   * `fact-drift`, `repeated-text`, `module-hygiene`, `duplicate-title`).
   */
  evidence?: string;
}

export interface IngestInput {
  content: string;
  type?: DocumentType;
  title?: string;
  tags?: string[];
  path?: string;
  smart?: boolean;
}

export const ASSET_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf"] as const;

export interface Asset {
  path: string;
  mimeType: string;
  title: string;
  type: DocumentType;
  sizeBytes: number;
}
