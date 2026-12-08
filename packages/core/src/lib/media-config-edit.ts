/**
 * The `media` lists of `brain.config`, read and edited as syntax only (#2781,
 * epic #1777, design rev 4 §7). The config is parsed with the TypeScript
 * parser and never evaluated: only string literals in literal arrays of a
 * literal `media` object, in a directly exported object literal, are read or
 * changed. Anything else refuses with `config-not-literal`, so the owner
 * edits it by hand. An edit is a minimal splice; every other byte is kept.
 */
import ts from "typescript";

import {
  literalObject as sharedLiteralObject,
  literalProperties,
  parseConfigLiteral,
  unwrap,
  type RefuseConfigLiteral,
} from "./config-literal.js";

/** Why the config's `media` lists cannot be read or edited as literals. */
export class MediaConfigNotLiteral extends Error {
  readonly code = "config-not-literal";
}

export interface MediaPolicyLists {
  track: string[];
  ignore: string[];
}

/**
 * One approved change to the two lists: at most one entry added and at most
 * one removed, on different lists. Persist here adds a `media.track` entry
 * and may remove the `media.ignore` entry that would still win over it;
 * `brain config media` makes one change of any of the four kinds.
 */
export interface MediaPolicyEdit {
  addTrack?: string;
  removeTrack?: string;
  addIgnore?: string;
  removeIgnore?: string;
}

function refuse(reason: string): never {
  throw new MediaConfigNotLiteral(reason);
}

/** The shared front end's refusals in this editor's words. */
const refuseLiteral: RefuseConfigLiteral = (refusal) => {
  switch (refusal.reason) {
    case "invalid-json":
      return refuse("brain.config.json is not valid JSON");
    case "syntax":
      return refuse("the config has a syntax error");
    case "no-default-literal":
      return refuse("the config has no direct default-exported literal");
    case "not-define-config":
      return refuse("the default export is not a direct defineConfig literal");
    case "not-object":
      return refuse(`${refusal.what} is not an object literal`);
    case "not-assignment":
      return refuse(`${refusal.what} uses a spread, computed key, method or shorthand`);
    case "duplicate":
      return refuse(`${refusal.what} has a duplicate ${JSON.stringify(refusal.key)}`);
  }
};

const literalObject = (node: ts.Expression, what: string) =>
  sharedLiteralObject(node, what, refuseLiteral);
const properties = (node: ts.ObjectLiteralExpression, what: string) =>
  literalProperties(node, what, refuseLiteral);

function stringArray(node: ts.Expression, what: string): ts.ArrayLiteralExpression {
  const value = unwrap(node);
  if (
    !ts.isArrayLiteralExpression(value) ||
    value.elements.some((e) => !ts.isStringLiteralLike(e))
  ) {
    refuse(`${what} is not an array of string literals`);
  }
  return value;
}

interface Parsed {
  file: ts.SourceFile;
  prefix: string;
  input: string;
  root: ts.ObjectLiteralExpression;
  media: ts.ObjectLiteralExpression | null;
  track: ts.ArrayLiteralExpression | null;
  ignore: ts.ArrayLiteralExpression | null;
}

function parse(source: string, format: "ts" | "json"): Parsed {
  const { file, prefix, input, root } = parseConfigLiteral(source, format, refuseLiteral);
  const mediaProp = properties(root, "the config").get("media");
  if (!mediaProp) return { file, prefix, input, root, media: null, track: null, ignore: null };
  const media = literalObject(mediaProp.initializer, "media");
  const lists = properties(media, "media");
  const track = lists.get("track");
  const ignore = lists.get("ignore");
  return {
    file,
    prefix,
    input,
    root,
    media,
    track: track ? stringArray(track.initializer, "media.track") : null,
    ignore: ignore ? stringArray(ignore.initializer, "media.ignore") : null,
  };
}

const values = (array: ts.ArrayLiteralExpression | null) =>
  array ? array.elements.map((e) => (e as ts.StringLiteralLike).text) : [];

/** The literal `media.track` and `media.ignore` lists; absent lists are empty. */
export function readMediaPolicyLists(source: string, format: "ts" | "json"): MediaPolicyLists {
  const parsed = parse(source, format);
  return { track: values(parsed.track), ignore: values(parsed.ignore) };
}

/** Insert `text` as a new last property of `node`. */
function appendProperty(
  input: string,
  node: ts.ObjectLiteralExpression,
  file: ts.SourceFile,
  text: string,
): { at: number; insert: string } {
  const last = node.properties.at(-1);
  if (!last) {
    const open = node.getStart(file) + 1;
    return { at: open, insert: ` ${text} ` };
  }
  // A trailing comma stays where it is: the new property follows it.
  const comma = input.slice(last.end).match(/^\s*,/);
  return comma
    ? { at: last.end + comma[0].length, insert: ` ${text},` }
    : { at: last.end, insert: `, ${text}` };
}

/**
 * The config text with `edit` applied, and the lists it leaves. Adding a
 * pattern already listed changes nothing; removing one not listed refuses.
 * Both edits are planned against the original text and spliced from the end,
 * so neither moves the other.
 */
export function planMediaPolicyEdit(
  source: string,
  format: "ts" | "json",
  edit: MediaPolicyEdit,
): { text: string; lists: MediaPolicyLists } {
  const parsed = parse(source, format);
  const { file, input } = parsed;
  const adds = (["track", "ignore"] as const).filter(
    (l) => edit[l === "track" ? "addTrack" : "addIgnore"] !== undefined,
  );
  const removes = (["track", "ignore"] as const).filter(
    (l) => edit[l === "track" ? "removeTrack" : "removeIgnore"] !== undefined,
  );
  if (adds.length > 1 || removes.length > 1 || (adds.length === 1 && adds[0] === removes[0]))
    refuse("one edit adds at most one entry and removes at most one, on different lists");
  const splices: Array<{ start: number; end: number; text: string }> = [];
  const lists: MediaPolicyLists = { track: values(parsed.track), ignore: values(parsed.ignore) };
  for (const list of adds) {
    const pattern = (list === "track" ? edit.addTrack : edit.addIgnore)!;
    if (lists[list].includes(pattern)) continue;
    const literal = JSON.stringify(pattern),
      array = parsed[list];
    if (array) {
      const last = array.elements.at(-1);
      if (last) splices.push({ start: last.end, end: last.end, text: `, ${literal}` });
      else splices.push({ start: array.getStart(file), end: array.end, text: `[${literal}]` });
    } else if (parsed.media) {
      const { at, insert } = appendProperty(input, parsed.media, file, `"${list}": [${literal}]`);
      splices.push({ start: at, end: at, text: insert });
    } else {
      const { at, insert } = appendProperty(
        input,
        parsed.root,
        file,
        `"media": { "${list}": [${literal}] }`,
      );
      splices.push({ start: at, end: at, text: insert });
    }
    lists[list].push(pattern);
  }
  for (const list of removes) {
    const pattern = (list === "track" ? edit.removeTrack : edit.removeIgnore)!;
    const array = parsed[list];
    const elements = array?.elements ?? ([] as unknown as ts.NodeArray<ts.Expression>);
    const i = elements.findIndex((e) => (e as ts.StringLiteralLike).text === pattern);
    if (i < 0) refuse(`media.${list} does not list ${JSON.stringify(pattern)}`);
    const el = elements[i]!;
    if (elements.length === 1)
      splices.push({ start: array!.getStart(file), end: array!.end, text: "[]" });
    else if (i < elements.length - 1)
      splices.push({ start: el.getStart(file), end: elements[i + 1]!.getStart(file), text: "" });
    else splices.push({ start: elements[i - 1]!.end, end: el.end, text: "" });
    lists[list].splice(lists[list].indexOf(pattern), 1);
  }
  let text = input;
  for (const s of splices.sort((a, b) => b.start - a.start))
    text = text.slice(0, s.start) + s.text + text.slice(s.end);
  text = text.slice(parsed.prefix.length);
  // The result must read back as exactly the intended lists.
  const after = readMediaPolicyLists(text, format);
  if (JSON.stringify(after) !== JSON.stringify(lists))
    refuse("the edited config does not read back as the intended lists");
  return { text, lists: after };
}
