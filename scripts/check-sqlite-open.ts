// Refuses opening a `bun:sqlite` connection in ui-server source outside src/db/ (#5262).
//
// Why: every SQLite connection ui-server opens has rules that hold only if the
// connection is made in one place: the UI database's migrations and write
// worker (`createUiDb`, `openSqliteWriter`), the brain index's schema gate
// (`openBrainDb`), and whatever the serving connection must refuse. A
// connection opened anywhere else skips them without anyone noticing. So
// packages/ui-server/src/db/ is the only directory that constructs a
// `Database`; everything else opens one through a helper there (`openSqlite`,
// packages/ui-server/src/db/open.ts, for a file with no other rules).
//
// The rule: under packages/ui-server/src, outside packages/ui-server/src/db/,
// every way to open a connection from `bun:sqlite`'s `Database` is refused:
// `new Database(…)` and its static factories `Database.open(…)` and
// `Database.deserialize(…)`, with the class imported by name, renamed, as the
// module's default export or through a namespace import. Detection is
// AST-based, so a comment or a string that mentions `new Database(` does not
// trip it. There is no allow list: a new site is a new helper in src/db/.

import { readFileSync } from "fs";
import { relative, resolve } from "path";
import ts from "typescript";
import { parse, treeFiles } from "./lib/source";

const SCOPE = "packages/ui-server/src/**/*.{ts,tsx}";
const OWNER = "packages/ui-server/src/db/";

export interface Finding { file: string; line: number; column: number; message: string }

/** The names one file binds to `bun:sqlite`'s `Database`: direct or renamed imports, and namespace imports. */
function sqliteNames(source: ts.SourceFile): { classes: Set<string>; namespaces: Set<string> } {
  const classes = new Set<string>(), namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== "bun:sqlite") continue;
    // bun:sqlite's default export is the Database class too.
    if (statement.importClause?.name) classes.add(statement.importClause.name.text);
    const bindings = statement.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    else for (const element of bindings.elements) {
      if (["Database", "default"].includes((element.propertyName ?? element.name).text)) classes.add(element.name.text);
    }
  }
  return { classes, namespaces };
}

/** The static factories that open a connection as the constructor does. */
const FACTORIES = new Set(["open", "deserialize"]);

/** Every connection `bun:sqlite`'s Database opens in one source file: constructed, or from a static factory. */
function sites(file: string, text: string): Finding[] {
  const source = parse(file, text);
  const { classes, namespaces } = sqliteNames(source);
  if (classes.size === 0 && namespaces.size === 0) return [];
  // `Database`, `Renamed`, `sqlite.Database` or `sqlite.default`.
  const isClass = (node: ts.Expression) => (ts.isIdentifier(node) && classes.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) && ["Database", "default"].includes(node.name.text) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text));
  const found: Finding[] = [];
  const report = (node: ts.Node, what: string) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push({ file, line: line + 1, column: character + 1,
      message: `${what} outside packages/ui-server/src/db/ — open the file through a helper there (openSqlite, deserializeSqlite, createUiDb, openBrainDb)` });
  };
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && isClass(node.expression)) report(node, "new Database()");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      FACTORIES.has(node.expression.name.text) && isClass(node.expression.expression)) report(node, `Database.${node.expression.name.text}()`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Checks `files` (path → text): every construction outside src/db/ is a finding. */
export function check(files: ReadonlyMap<string, string>): Finding[] {
  return [...files].sort(([a], [b]) => a.localeCompare(b))
    .filter(([file]) => !file.startsWith(OWNER))
    .flatMap(([file, text]) => sites(file, text));
}

export function scanTree(root: string): Finding[] {
  const files = new Map<string, string>();
  for (const file of treeFiles(root, SCOPE)) files.set(file, readFileSync(resolve(root, file), "utf8"));
  return check(files);
}

/** The gate as `bun run lint` runs it: prints its findings, returns its exit code. */
export function lintGate(root: string): number {
  const findings = scanTree(root);
  if (findings.length === 0) {
    console.log("ui-server opens SQLite connections only in packages/ui-server/src/db/.");
    return 0;
  }
  console.error("bun:sqlite connections opened outside packages/ui-server/src/db/:");
  for (const f of findings) console.error(`  ${relative(root, resolve(root, f.file))}:${f.line}:${f.column}: ${f.message}`);
  console.error(`\n${findings.length} finding(s); see scripts/check-sqlite-open.ts.`);
  return 1;
}

if (import.meta.main) process.exit(lintGate(resolve(process.argv[2] ?? process.cwd())));
