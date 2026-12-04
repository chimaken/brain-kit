/**
 * The published `tokens.css` export, as one plain file: the token values
 * (`src/tokens.css`) followed by the component rules that read them
 * (`src/components.css`). The source keeps them apart (#5266); a consumer that
 * imports the export gets the same rules in the same order as when they were
 * one file. `scripts/build-execution.ts` writes it to `dist/tokens.css`, and a
 * test that renders the kit's stylesheet without a build reads it here.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dir, "..", "src");

/** The source files the export joins, in cascade order. */
export const PUBLISHED_TOKENS_PARTS = ["tokens.css", "components.css"] as const;

export function publishedTokensCss(src = SRC): string {
  return PUBLISHED_TOKENS_PARTS.map((name) => readFileSync(join(src, name), "utf8")).join("\n");
}
