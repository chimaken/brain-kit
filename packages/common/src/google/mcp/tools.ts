import { z } from "zod";
import { GMAIL_LIMITS, GMAIL_SEARCH_INPUT, type GmailOperation } from "../catalog.js";
import { GMAIL_DRAFT_ID_PATTERN, GMAIL_MESSAGE_ID_PATTERN, GMAIL_THREAD_ID_PATTERN } from "../ids.js";
import type { outputs } from "./codecs.js";

// The subset of public tool arguments that these catalog operations send. Raw MIME is unavailable.
const format = z.enum(["METADATA_ONLY", "FULL_CONTENT", "PLAIN_TEXT", "MINIMAL"]).optional();
const tools = {
  search_threads: z.strictObject({
    query: GMAIL_SEARCH_INPUT.shape.query, pageSize: z.int().min(1).max(GMAIL_LIMITS.searchMax).default(GMAIL_LIMITS.searchDefault),
    // The spike observed this view; it applies Google's omissions (spam, suspected prompt
    // injection and others), which the ids-only view's counts may not.
    pageToken: z.string().min(1).optional(), view: z.literal("THREAD_VIEW_MINIMAL").default("THREAD_VIEW_MINIMAL"),
  }),
  get_thread: z.strictObject({ threadId: z.string().regex(GMAIL_THREAD_ID_PATTERN), messageFormat: format }),
  get_message: z.strictObject({ messageId: z.string().regex(GMAIL_MESSAGE_ID_PATTERN), messageFormat: format }),
  get_draft: z.strictObject({ draftId: z.string().regex(GMAIL_DRAFT_ID_PATTERN), messageFormat: format }),
  list_labels: z.strictObject({}),
};
export const operations = {
  "gmail.search": "search_threads", "gmail.thread.get": "get_thread", "gmail.message.get": "get_message",
  "gmail.draft.get": "get_draft", "gmail.labels.list": "list_labels",
} as const satisfies Partial<Record<GmailOperation, keyof typeof tools>>;
export type McpReadOperation = keyof typeof operations;
export type Tool = keyof typeof tools;
export type McpInput<O extends McpReadOperation> = z.input<(typeof tools)[(typeof operations)[O]]>;
export type McpValue<O extends McpReadOperation> = z.output<(typeof outputs)[(typeof operations)[O]]>;
export const inputFor = <T extends Tool>(tool: T) => tools[tool];

export type HeaderParameter = { field: string; header: string };
export type Catalog = Map<Tool, HeaderParameter[]>;

export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Restrictive keywords we cannot establish compatibility for make only this tool unavailable.
// Description, titles and other annotations have no bearing on the accepted arguments.
const annotations = new Set(["description", "title", "default", "examples", "deprecated", "$schema", "$id", "readOnly", "writeOnly"]);
function compatibleKeys(schema: Record<string, unknown>, supported: string[]): boolean {
  return Object.keys(schema).every(k => annotations.has(k) || k.startsWith("x-") || supported.includes(k));
}

function headersFor(name: Tool, schema: unknown): HeaderParameter[] | undefined {
  if (!object(schema) || schema.type !== "object" || !compatibleKeys(schema, ["type", "properties", "required", "additionalProperties"])) return;
  const props = schema.properties === undefined ? {} : schema.properties;
  const required = schema.required === undefined ? [] : schema.required;
  if (!object(props) || !Array.isArray(required)) return;
  const ours = z.toJSONSchema(tools[name], { io: "output", unrepresentable: "any" });
  if (!required.every(key => typeof key === "string" && ours.required?.includes(key))) return;
  const headers: HeaderParameter[] = [];
  for (const [field, expected] of Object.entries(ours.properties ?? {})) {
    const live = props[field];
    if (!object(expected) || !object(live) || !compatibleKeys(live, ["type", "enum", "format", "minimum", "maximum", "minLength", "maxLength", "pattern"])) return;
    if (expected.type !== live.type && !(expected.type === "integer" && live.type === "number")) return;
    if (live.format !== undefined && !(expected.type === "integer" && (live.format === "int32" || live.format === "int64")
      && typeof expected.minimum === "number" && expected.minimum >= 0 && typeof expected.maximum === "number" && expected.maximum <= 2_147_483_647)) return;
    const values = expected.enum ?? (expected.const === undefined ? undefined : [expected.const]);
    if (live.enum !== undefined && (!Array.isArray(live.enum) || !values?.every(v => (live.enum as unknown[]).includes(v)))) return;
    if (live.pattern !== undefined && live.pattern !== expected.pattern) return;
    for (const key of ["minimum", "minLength"] as const) {
      if (live[key] !== undefined && (typeof live[key] !== "number" || live[key] > (expected[key] ?? (key === "minLength" ? 0 : -Infinity)))) return;
    }
    for (const key of ["maximum", "maxLength"] as const) {
      if (live[key] !== undefined && (typeof live[key] !== "number" || live[key] < (expected[key] ?? Infinity))) return;
    }
    const header = live["x-mcp-header"];
    if (header !== undefined) {
      if (typeof header !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header)
        || headers.some(p => p.header.toLowerCase() === header.toLowerCase())) return;
      headers.push({ field, header });
    }
  }
  return headers;
}

export function readCatalog(server: "gmail" | "calendar", entries: unknown[]): Catalog {
  const catalog: Catalog = new Map();
  const seen = new Set<Tool>();
  for (const entry of entries) {
    if (server !== "gmail" || !object(entry) || typeof entry.name !== "string" || !Object.hasOwn(tools, entry.name)) continue;
    const name = entry.name as Tool;
    const headers = headersFor(name, entry.inputSchema);
    if (!seen.has(name) && headers) catalog.set(name, headers);
    else catalog.delete(name);
    seen.add(name);
  }
  return catalog;
}
