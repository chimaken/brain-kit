// Refuses `bun:sqlite`'s `Database` class as a value in ui-server source outside src/db/ (#5262).
//
// Why: every SQLite connection ui-server opens has rules that hold only if the
// connection is made in one place: the UI database's migrations and write
// worker (`createUiDb`, `openSqliteWriter`), the brain index's schema gate
// (`openBrainDb`), and whatever the serving connection must refuse. A
// connection opened anywhere else skips them without anyone noticing. So
// packages/ui-server/src/db/ is the only directory that constructs a
// `Database`; everything else opens one through a helper there (`openSqlite`
// and `deserializeSqlite`, packages/ui-server/src/db/open.ts, for a file or an
// image with no other rules).
//
// The rule gates the binding, not the call: a file that cannot name the class
// as a value cannot construct it, alias it, subclass it or call its static
// factories (`Database.open`, `Database.deserialize`). Under
// packages/ui-server/src, outside packages/ui-server/src/db/, it refuses:
//   - a static import from `bun:sqlite` that binds `Database` or the default
//     export as a value (named, renamed or default), or a namespace import;
//   - an import-equals (`import sqlite = require("bun:sqlite")`);
//   - any call whose first argument is the literal specifier "bun:sqlite",
//     whatever the callee: `require(...)`, a dynamic `import(...)`, and the
//     indirect loaders `createRequire(import.meta.url)(...)` or its aliased
//     result, `import.meta.require(...)`, `process.getBuiltinModule(...)` and
//     `globalThis.require(...)` (#5427);
//   - an export from `bun:sqlite`.
// Type-only imports and exports, the type position `import("bun:sqlite").Database`
// and value imports of anything else (such as `constants`) stay allowed.
// Detection is AST-based, so a comment or a string that mentions the module
// does not trip it. A computed specifier (`require("bun:" + "sqlite")`) and
// reaching the class through a value (`db.constructor`) are deliberate
// evasion that an AST gate cannot bound, so they are not covered. There is
// no allow list: a new site is a new helper in src/db/.

import { readFileSync } from "fs";
import { relative, resolve } from "path";
import ts from "typescript";
import { leadingImportsEnd, parseShallow, treeFiles } from "../lib/source";

const SCOPE = "packages/ui-server/src/**/*.{ts,tsx}";
const OWNER = "packages/ui-server/src/db/";
const MODULE = "bun:sqlite";
const CLASS_NAMES = new Set(["Database", "default"]);

interface Finding {
  file: string;
  line: number;
  column: number;
  message: string;
}

const isModule = (node: ts.Node | undefined): boolean =>
  !!node && ts.isStringLiteralLike(node) && node.text === MODULE;

/** What in one file makes `bun:sqlite`'s Database available as a value. */
function sites(file: string, text: string): Finding[] {
  if (!text.includes(MODULE)) return [];
  let source: ts.SourceFile | undefined;
  const end = leadingImportsEnd(text);
  if (end > 0 && !text.includes(MODULE, end)) {
    source = ts.createSourceFile(
      file,
      text.slice(0, end),
      ts.ScriptTarget.ESNext,
      false,
      ts.ScriptKind.TS,
    );
  }
  source ??= parseShallow(file, text);
  const found: Finding[] = [];
  const report = (node: ts.Node, what: string) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({
      file,
      line: line + 1,
      column: character + 1,
      message: `${what} outside packages/ui-server/src/db/ — open the file through a helper there (openSqlite, deserializeSqlite, createUiDb, openBrainDb)`,
    });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && isModule(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) report(node, "a value import of bun:sqlite's default export");
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          report(node, "a namespace import of bun:sqlite");
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (!element.isTypeOnly && CLASS_NAMES.has((element.propertyName ?? element.name).text))
              report(element, "a value import of bun:sqlite's Database");
          }
        }
      }
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      isModule(node.moduleReference.expression)
    )
      report(node, "an import-equals of bun:sqlite");
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && isModule(node.moduleSpecifier))
      report(node, "an export from bun:sqlite");
    if (ts.isCallExpression(node) && isModule(node.arguments[0])) {
      const callee = node.expression;
      report(
        node,
        callee.kind === ts.SyntaxKind.ImportKeyword
          ? "a dynamic import of bun:sqlite"
          : ts.isIdentifier(callee) && callee.text === "require"
            ? "a require of bun:sqlite"
            : "a loader call that takes bun:sqlite",
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Checks `files` (path → text): every value binding of the class outside src/db/ is a finding. */
export function check(files: ReadonlyMap<string, string>): Finding[] {
  return [...files]
    .sort(([a], [b]) => a.localeCompare(b))
    .filter(([file]) => !file.startsWith(OWNER))
    .flatMap(([file, text]) => sites(file, text));
}

export function scanTree(root: string): Finding[] {
  const files = new Map<string, string>();
  for (const file of treeFiles(root, SCOPE))
    files.set(file, readFileSync(resolve(root, file), "utf8"));
  return check(files);
}

/** The gate as `bun run lint` runs it: prints its findings, returns its exit code. */
export function lintGate(root: string): number {
  const findings = scanTree(root);
  if (findings.length === 0) {
    console.log("ui-server opens SQLite connections only in packages/ui-server/src/db/.");
    return 0;
  }
  console.error("bun:sqlite's Database available outside packages/ui-server/src/db/:");
  for (const f of findings)
    console.error(`  ${relative(root, resolve(root, f.file))}:${f.line}:${f.column}: ${f.message}`);
  console.error(`\n${findings.length} finding(s); see scripts/checks/check-sqlite-open.ts.`);
  return 1;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? process.cwd())));
