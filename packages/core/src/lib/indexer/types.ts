/**
 * The indexer's vocabulary: what a run is given, what it reports, and the
 * intermediate shapes its phases hand to each other.
 *
 * `IndexRun` is the piece that makes the pipeline composable. Every phase
 * takes it, so a phase's signature says what it consumes and produces rather
 * than closing over a thousand lines of shared locals — and `report()`
 * replaces the `if (!quiet) console.log(...)` that used to be repeated at
 * every step.
 */
import type { Database } from "bun:sqlite";

import type { Asset } from "../types.js";
import type { EmbeddingProvider } from "../seams.js";
import type { Enrichment } from "../enrichment.js";
import type { Taxonomy } from "../taxonomy.js";

export interface IndexStats {
  total: number;
  added: number;
  updated: number;
  deleted: number;
  unchanged: number;
  chunks: number;
  embeddings: number;
  assets: number;
  /** Wall time of the graph precompute; 0 when it was skipped. */
  graphMs: number;
  /** Markdown documents in the rebuilt graph; 0 when it was skipped. */
  graphNodes: number;
}

/**
 * Everything the indexer needs beyond the database handle. `root` and
 * `taxonomy` replace the module-level ROOT/DB_PATH and the hardcoded
 * type/dir/exclusion/anchor tables of the reference brain. The embedding
 * provider and enrichment are injected seams (config resolves the built-ins);
 * absent, embedding/description work degrades exactly as the source did with
 * no API key configured.
 */
export interface IndexOptions {
  root: string;
  taxonomy: Taxonomy;
  force?: boolean;
  quiet?: boolean;
  /** Run the embedding pass (chunk vectors + multimodal asset vectors). */
  embeddings?: boolean;
  /** Injected embedding provider; absent → no vectors are written. */
  provider?: EmbeddingProvider;
  /** Injected enrichment (asset descriptions + chunk contexts); absent → degrades. */
  enrichment?: Enrichment;
  /** Rebuild the derived graph tables at the end of the run. Default: true. */
  graph?: boolean;
  /**
   * Prune unreachable lines from the sidecar caches under the brain root at
   * the end of the run. Default: true. An index that is not the brain's own
   * (a hygiene repair's in-memory projection) passes false: it must change
   * no file under the root.
   */
  pruneCaches?: boolean;
  /**
   * Exact repo-relative markdown paths that changed since the index was last
   * complete. Only these files are read and written; every corpus-wide
   * structure (link resolution, the link graph, supersedes, the graph tables)
   * is still rebuilt from the whole index, so the result matches a fresh
   * build of the same Markdown. A path that is gone, excluded or no longer a
   * valid document loses its row. Ignored, for a complete run, when the index
   * has no markdown yet, a full-text rebuild or chunker change is due, or the
   * run is `force` or embeds.
   */
  paths?: readonly string[];
}

/** Shared, read-mostly state threaded through every phase of one index run. */
export interface IndexRun {
  db: Database;
  root: string;
  taxonomy: Taxonomy;
  force: boolean;
  /** Run the embedding pass (chunk vectors + multimodal asset vectors). */
  wantEmbeddings: boolean;
  /** Injected embedding provider; absent → no vectors are written. */
  provider?: EmbeddingProvider;
  /** Injected enrichment (asset descriptions + chunk contexts). */
  enrichment?: Enrichment;
  /** ISO timestamp stamped on every row this run writes. One per run, so a
   *  run's documents share an `indexed_at` and staleness comparisons are
   *  stable regardless of how long the run took. It is the run's start
   *  rounded up to the next millisecond, and the run reads no file before the
   *  clock has passed it. */
  now: string;
  /** Frozen policy and concrete recipient for this embedding run. */
  embeddingRouting?: {
    rules: import("@schlessera/brain-common/internal/governance-policy").EffectiveGovernancePolicy["providers"];
    recipient?: string;
    excludedDocuments: number[];
  };

  stats: IndexStats;
  /**
   * `documents_fts` is rebuilt this run for another `search.language`: every
   * markdown document is rewritten into it, as if changed, and the persist
   * transaction recreates the table first (see indexer/fts.ts).
   */
  ftsRebuilt?: boolean;
  /**
   * Whether a `--force` run carried its markdown vectors before wiping them,
   * into the connection's carry table keyed by a hash of the text they were
   * embedded from. Set only when the configured provider is the one that
   * produced them; see `vectors.ts`.
   */
  carriedVectors?: boolean;
  /** Progress line, suppressed by `quiet`. */
  report(message: string): void;
  /** Warning line on stderr, including in quiet/JSON mode. */
  warn(message: string): void;
}

/** A markdown file that parsed cleanly and needs (re)writing to the index. */
export interface ParsedFile {
  path: string;
  data: Record<string, any>;
  content: string;
  hash: string;
  mtime: string;
  isNew: boolean;
  isChanged: boolean;
}

/** The document rows already in the index, keyed by path, as the run found them. */
export interface ExistingDoc {
  id: number;
  /** `markdown`, or the asset kind; decides which scan the row is swept against. */
  asset_type: string;
  content_hash: string | null;
  /** The chunker version the document's chunks came from; null before versions were recorded. */
  chunker_version: number | null;
  accepted_mtime: string | null;
  stat_fingerprint: string | null;
}

/** What the parse phase learned about the corpus as a whole. */
export interface ParseResult {
  files: ParsedFile[];
  /** path -> title, for every VALID markdown file (not just changed ones) —
   *  wiki-link resolution needs the whole corpus. */
  fileMap: Map<string, string>;
  /** lowercased alias -> paths claiming it, corpus-wide for the same reason. */
  aliasMap: Map<string, string[]>;
}

/**
 * An asset whose bytes changed (or whose description needs a retry). It
 * carries no bytes: the description step reads the file and checks it
 * against `hash`.
 */
export interface AssetTask {
  asset: Asset;
  docId: number;
  hash: string;
}

/** An asset queued for vector embedding, with the description to embed. */
export interface AssetEmbedTask {
  docId: number;
  path: string;
  mimeType: string;
  description: string;
  docType: string;
}
