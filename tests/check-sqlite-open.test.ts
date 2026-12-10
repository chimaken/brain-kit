/**
 * The SQLite open gate (scripts/checks/check-sqlite-open.ts, #5262): ui-server names
 * `bun:sqlite`'s `Database` as a value only under packages/ui-server/src/db/,
 * so nothing else can construct, alias, subclass or call a factory of it.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "path";
import { check, scanTree } from "../scripts/checks/check-sqlite-open";

const ROOT = resolve(import.meta.dir, "..");
const FILE = "packages/ui-server/src/inbox/harbour.ts";
const run = (text: string, file = FILE) => check(new Map([[file, text]]));

describe("the refused shapes", () => {
  test("every way to bind the class as a value outside src/db/ is refused with its line", () => {
    for (const binding of [
      'import { Database } from "bun:sqlite";',
      'import { Database as Sqlite } from "bun:sqlite";',
      'import { default as Sqlite } from "bun:sqlite";',
      'import Database from "bun:sqlite";',
      'import Sqlite, { constants } from "bun:sqlite";',
      'import * as sqlite from "bun:sqlite";',
      'import sqlite = require("bun:sqlite");',
      'const { Database } = require("bun:sqlite");',
      'const { Database } = await import("bun:sqlite");',
      'export { Database } from "bun:sqlite";',
      'const { Database } = createRequire(import.meta.url)("bun:sqlite");',
      'const load = createRequire(import.meta.url); const { Database } = load("bun:sqlite");',
      'const { Database } = import.meta.require("bun:sqlite");',
      'const { Database } = process.getBuiltinModule("bun:sqlite");',
      'const { Database } = globalThis.require("bun:sqlite");',
    ]) {
      const text = `// The harbour's ledger.\n${binding}\nexport const open = (path: string) => path;\n`;
      expect({ binding, findings: run(text).map((f) => ({ file: f.file, line: f.line })) }).toEqual(
        { binding, findings: [{ file: FILE, line: 2 }] },
      );
    }
    expect(run('import { Database } from "bun:sqlite";\n')[0]!.message).toContain(
      "packages/ui-server/src/db/",
    );
  });
});

describe("what the gate leaves alone", () => {
  test("src/db/ itself, type-only bindings, other values of the module and other classes", () => {
    expect(
      run(
        'import { Database } from "bun:sqlite";\nexport const open = (path: string) => new Database(path);\n',
        "packages/ui-server/src/db/open.ts",
      ),
    ).toEqual([]);
    for (const text of [
      'import type { Database } from "bun:sqlite";\nexport type Handle = Database;\n',
      'import { type Database, constants } from "bun:sqlite";\nexport const flag = constants.SQLITE_OPEN_READONLY;\nexport type Handle = Database;\n',
      'import { constants as sqlite } from "bun:sqlite";\nexport const flag = sqlite.SQLITE_FCNTL_PERSIST_WAL;\n',
      'export type Handle = import("bun:sqlite").Database;\n',
      'export type { Database } from "bun:sqlite";\n',
      'import { Database } from "./ledger";\nexport const ledger = new Database();\n',
      '// new Database("bun:sqlite")\nexport const note = "import(\\"bun:sqlite\\")";\n',
    ])
      expect({ text, findings: run(text) }).toEqual({ text, findings: [] });
  });
});

test("the tree passes: every ui-server connection opens under src/db/", () => {
  expect(scanTree(ROOT)).toEqual([]);
});
