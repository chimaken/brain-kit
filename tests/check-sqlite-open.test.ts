/**
 * The SQLite open gate (scripts/check-sqlite-open.ts, #5262): ui-server
 * constructs `bun:sqlite` connections only under packages/ui-server/src/db/.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "path";
import { check, scanTree } from "../scripts/check-sqlite-open";

const ROOT = resolve(import.meta.dir, "..");
const FILE = "packages/ui-server/src/inbox/harbour.ts";
const run = (text: string, file = FILE) => check(new Map([[file, text]]));

describe("the refused shapes", () => {
  test("a named, renamed or namespace Database construction outside src/db/ is refused with its line", () => {
    for (const text of [
      'import { Database } from "bun:sqlite";\nexport const open = (path: string) => new Database(path, { readonly: true });\n',
      'import { Database as Sqlite } from "bun:sqlite";\nexport const open = (path: string) => new Sqlite(path);\n',
      'import * as sqlite from "bun:sqlite";\nexport const open = (path: string) => new sqlite.Database(path);\n',
    ]) {
      expect({ text, findings: run(text).map(f => ({ file: f.file, line: f.line })) }).toEqual({ text, findings: [{ file: FILE, line: 2 }] });
    }
    expect(run('import { Database } from "bun:sqlite";\nexport const a = new Database(":memory:");\n')[0]!.message).toContain("packages/ui-server/src/db/");
  });
});

describe("what the gate leaves alone", () => {
  test("src/db/ itself, other packages' classes, types, and text that only mentions it", () => {
    const open = 'import { Database } from "bun:sqlite";\nexport const open = (path: string) => new Database(path);\n';
    expect(run(open, "packages/ui-server/src/db/open.ts")).toEqual([]);
    expect(run('import { Database } from "./ledger";\nexport const ledger = new Database();\n')).toEqual([]);
    expect(run('import type { Database } from "bun:sqlite";\n// new Database(path)\nexport const note = "new Database(path)";\nexport type Handle = Database;\n')).toEqual([]);
  });
});

test("the tree passes: every ui-server connection opens under src/db/", () => {
  expect(scanTree(ROOT)).toEqual([]);
});
