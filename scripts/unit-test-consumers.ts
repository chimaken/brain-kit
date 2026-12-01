/** Additive unit proof inputs; unresolved imports select their runnable owners. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import type { CheckPlan } from "./ci-plan";
import { resolveRuntimeModule } from "./runtime-module-resolution";
import { discoverTests } from "./test-shards";

export interface UnitImportGraph {
  tests: string[];
  /** Dependency -> immediate consumers, including statically named fixture scripts. */
  reverse: Map<string, Set<string>>;
  unresolved: Map<string, string[]>;
}

const builtins = new Set(builtinModules.flatMap(name => [name, `node:${name}`]));
const sourceExtension = /\.[cm]?[jt]sx?$/i;
const options: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
  customConditions: ["bun"], resolveJsonModule: true, allowImportingTsExtensions: true,
  jsx: ts.JsxEmit.ReactJSX,
};
const inside = (root: string, path: string) => {
  const value = relative(root, path).replaceAll("\\", "/");
  return value && !value.startsWith("../") && !isAbsolute(value) ? value : undefined;
};
const stem = (path: string) => basename(path).replace(/\.[cm]?[jt]sx?$/i, "");

const LOADER_IDENTIFIERS = new Set(["require", "createRequire", "globalThis", "global"]);

function initializerUsesLoader(expr: ts.Expression): boolean {
  let unsafe = false;
  const visit = (node: ts.Node) => {
    if (unsafe) return;
    if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isMetaProperty(node)) { unsafe = true; return; }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isPropertyKey = (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node);
      if (!isPropertyKey && (node.text === "module" || LOADER_IDENTIFIERS.has(node.text))) {
        unsafe = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return unsafe;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) out.add(name.text);
  else for (const element of name.elements) {
    if (ts.isBindingElement(element)) collectBindingNames(element.name, out);
  }
}

function bindingNamesFromDeclaration(node: ts.Node): Array<{ name: string; safe: boolean }> {
  const names = new Set<string>();
  let safe = true;
  if (ts.isVariableDeclaration(node)) {
    collectBindingNames(node.name, names);
    if (node.initializer && initializerUsesLoader(node.initializer)) safe = false;
  } else if (ts.isParameter(node)) {
    collectBindingNames(node.name, names);
    if (node.initializer && initializerUsesLoader(node.initializer)) safe = false;
  } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
    if (node.name) names.add(node.name.text);
  } else if (ts.isCatchClause(node) && node.variableDeclaration) {
    collectBindingNames(node.variableDeclaration.name, names);
  }
  return [...names].map(name => ({ name, safe }));
}

function collectImmediateBindings(container: ts.Node): Map<string, boolean> {
  const bindings = new Map<string, boolean>();
  const record = (name: string, safe: boolean) => {
    const prev = bindings.get(name);
    // Shadowing or ambiguous duplicate bindings in the same scope stay unresolved (#5174).
    bindings.set(name, prev === undefined ? safe : false);
  };
  const visitDecl = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
      }
      return;
    }
    if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
      for (const entry of bindingNamesFromDeclaration(node)) record(entry.name, entry.safe);
      return;
    }
    if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      // Only `var` hoists to the enclosing block/function; `let`/`const` stay scoped to the loop itself.
      if (node.initializer && ts.isVariableDeclarationList(node.initializer) &&
          !(node.initializer.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))) {
        for (const decl of node.initializer.declarations) {
          for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
        }
      }
      return;
    }
  };
  if (ts.isFunctionLike(container)) {
    for (const param of container.parameters) {
      for (const entry of bindingNamesFromDeclaration(param)) record(entry.name, entry.safe);
    }
    if (ts.isFunctionExpression(container) && container.name) record(container.name.text, true);
  }
  if (ts.isCatchClause(container)) {
    for (const entry of bindingNamesFromDeclaration(container)) record(entry.name, entry.safe);
  }
  if (ts.isForStatement(container) || ts.isForInStatement(container) || ts.isForOfStatement(container)) {
    if (container.initializer && ts.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) {
        for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
      }
    }
  }
  if (ts.isBlock(container) || ts.isSourceFile(container) || ts.isModuleBlock(container) || ts.isCaseClause(container) || ts.isDefaultClause(container)) {
    for (const stmt of container.statements) visitDecl(stmt);
  }
  return bindings;
}

/** Resolve whether a bare `module` identifier is a safe local lexical binding (#5174). */
function isSafeLocalModuleBinding(node: ts.Identifier, ast: ts.SourceFile): boolean {
  if (node.text !== "module") return false;
  // Walk enclosing lexical scopes from innermost to outermost; fail closed on eval/with/shadowing.
  let foundSafe: boolean | undefined;
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isWithStatement(current)) return false;
    if (ts.isBlock(current) || ts.isFunctionLike(current) || ts.isForStatement(current) ||
        ts.isForInStatement(current) || ts.isForOfStatement(current) || ts.isCatchClause(current) ||
        ts.isCaseClause(current) || ts.isDefaultClause(current) || ts.isSourceFile(current)) {
      const bindings = collectImmediateBindings(current);
      if (bindings.has("module")) {
        const safe = bindings.get("module")!;
        if (!safe) return false;
        // Shadowed across nested lexical scopes stays unresolved per ci-utility.md:29-30.
        if (foundSafe !== undefined) return false;
        foundSafe = true;
      }
    }
  }
  if (!foundSafe) return false;
  // Fail closed if the file contains direct eval() or reassigns `module = ...` from a loader expression.
  let unsafe = false;
  const check = (child: ts.Node) => {
    if (unsafe) return;
    if (ts.isCallExpression(child) && ts.isIdentifier(child.expression) && child.expression.text === "eval") { unsafe = true; return; }
    if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(child.left) && child.left.text === "module") { unsafe = true; return; }
    ts.forEachChild(child, check);
  };
  check(ast);
  return !unsafe;
}

/** A new graph per planning invocation: no stale working-tree or dependency cache. */
export function discoverUnitImports(root: string): UnitImportGraph {
  root = realpathSync(root);
  const roots = ["packages", "tests"].filter(path => existsSync(join(root, path)));
  const tests = discoverTests(root, roots), leaves = new Set(tests);
  const reverse = new Map<string, Set<string>>(), unresolved = new Map<string, string[]>();
  const fixtures = new Map<string, string[]>();
  // Named spawned/file-read helpers are inputs too. Basename collisions add all
  // candidates; this is conservative ownership, not arbitrary expression evaluation.
  const inventory = (path: string) => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.toLowerCase() === "node_modules") continue;
      const file = `${path}/${entry.name}`;
      if (entry.isDirectory()) inventory(file);
      else if (sourceExtension.test(file) && !leaves.has(file) &&
          /^(?:tests\/|packages\/[^/]+\/tests\/)/.test(file)) {
        const key = stem(file), values = fixtures.get(key) ?? [];
        values.push(file); fixtures.set(key, values);
      }
    }
  };
  for (const path of roots) inventory(path);
  const visited = new Set<string>();
  const unknown = (file: string, reason: string) => {
    const reasons = unresolved.get(file) ?? [];
    if (!reasons.includes(reason)) reasons.push(reason);
    unresolved.set(file, reasons);
  };
  const input = (owner: string, target: string) => {
    const consumers = reverse.get(target) ?? new Set<string>();
    consumers.add(owner); reverse.set(target, consumers);
  };
  // Resolution reads package scopes as well as source bytes. Include absent
  // scopes too: adding/deleting package.json can redirect the same import.
  // These are metadata inputs, not missing executable source dependencies.
  const scopes = (owner: string, target: string) => {
    for (let dir = dirname(target); dir !== "."; dir = dirname(dir))
      input(owner, `${dir}/package.json`);
    input(owner, "package.json");
  };
  const edge = (owner: string, target: string) => {
    input(owner, target);
    scopes(owner, target);
    visit(target);
  };
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const absolute = resolve(root, file);
    let source: string;
    try {
      if (inside(root, absolute) !== file || realpathSync(absolute) !== absolute ||
          !(lstatSync(absolute).mode & 0o444) || !lstatSync(absolute).isFile()) {
        unknown(file, "Unsupported, unreadable or symbolic input"); return;
      }
      if (!sourceExtension.test(file)) return;
      source = readFileSync(absolute, "utf8");
    } catch { unknown(file, "Missing or unreadable input"); return; }
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    if ((ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics.length)
      unknown(file, "Invalid source");
    const imported = (specifier: string, typeOnly = false) => {
      // Module namespaces/defaults, destructuring, re-exports and dynamic
      // access can all expose createRequire/Module._load. Without evaluating
      // that dataflow, retain this source's runnable owners conservatively.
      if (!typeOnly && (specifier === "module" || specifier === "node:module"))
        unknown(file, "Unsupported module loader access");
      if (builtins.has(specifier) || specifier.startsWith("bun:")) return;
      scopes(file, file);
      const result = typeOnly ? ts.resolveModuleName(specifier, absolute, options, ts.sys).resolvedModule :
        resolveRuntimeModule(specifier, absolute, options);
      if (!result) {
        const asset = specifier.startsWith(".") ? resolve(dirname(absolute), specifier.split("?")[0]!) : "";
        const target = asset && inside(root, asset);
        if (target && existsSync(asset)) edge(file, target);
        else unknown(file, `Unresolved import: ${specifier}`);
        return;
      }
      const target = inside(root, result.resolvedFileName);
      if (target?.split("/").includes("node_modules") ||
          !target && result.isExternalLibraryImport && !specifier.startsWith("@schlessera/") && !specifier.startsWith(".")) return;
      if (!target) { unknown(file, `External source import: ${specifier}`); return; }
      edge(file, target);
    };
    const walk = (node: ts.Node) => {
      if (ts.isImportTypeNode(node)) {
        if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
          imported(node.argument.literal.text, true);
        else unknown(file, "Unsupported import type");
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
        imported(node.moduleSpecifier.text, ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly);
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const value = node.moduleReference.expression;
        if (value && ts.isStringLiteralLike(value)) imported(value.text, node.isTypeOnly);
        else unknown(file, "Unsupported import assignment");
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          /^(?:require|require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(node.expression.getText(ast)))) {
        if (node.arguments.length > 1 && /^(?:require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(node.expression.getText(ast)))
          unknown(file, "Unsupported custom resolution base");
        const value = node.arguments[0];
        if (value && ts.isStringLiteralLike(value)) imported(value.text);
        else unknown(file, `Computed import: ${node.getText(ast)}`);
      }
      if (ts.isIdentifier(node) && node.text === "require" &&
          !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
          !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text === "resolve"))
        unknown(file, "Unsupported require alias");
      if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === "createRequire" &&
          node.name.text !== "createRequire")
        unknown(file, "Unsupported require factory alias");
      if (ts.isCallExpression(node) && /^(?:createRequire|import\.meta\.glob)$/.test(node.expression.getText(ast)))
        unknown(file, "Runtime-selected loader");
      if (ts.isIdentifier(node) && (node.text === "Bun" || node.text === "module") ||
          ts.isMetaProperty(node) && node.getText(ast) === "import.meta") {
        const parent = node.parent;
        const object = node.getText(ast);
        const property = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined;
        const directCall = ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
        const indirectObject = ts.isVariableDeclaration(parent) && parent.initializer === node ||
          ts.isElementAccessExpression(parent) && parent.expression === node ||
          ts.isCallExpression(parent) && parent.arguments.some(argument => argument === node) ||
          ts.isParenthesizedExpression(parent);
        const resolver = property && /^(?:resolve|resolveSync|require)$/.test(property);
        const supportedCall = directCall && (object === "Bun" ? property === "resolveSync" : property === "resolve");
        if (object === "module" ? (property && /^(?:require|createRequire|_load|constructor)$/.test(property)) ||
            (indirectObject && !isSafeLocalModuleBinding(node as ts.Identifier, ast)) :
            indirectObject || resolver && !supportedCall)
          unknown(file, "Unsupported loader object or resolver alias");
      }
      if (/^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/.test(file) &&
          (ts.isTemplateExpression(node) && sourceExtension.test(node.templateSpans.at(-1)!.literal.text) ||
           ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
           ts.isStringLiteralLike(node.right) && sourceExtension.test(node.right.text)))
        unknown(file, "Computed source/fixture reference");
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
          /^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/.test(file) &&
          !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent) &&
          !ts.isExternalModuleReference(node.parent)) {
        // Fixed names also occur in shell payloads or extension-appending helpers.
        // This never evaluates interpolations; ambiguous names retain all matches.
        const values = /^[./\w-]+$/.test(node.text) ? [node.text] :
          [...node.text.matchAll(/(?:^|[\s"'`])([./\w-]+\.[cm]?[jt]sx?)(?=$|[\s"'`?])/g)].map(match => match[1]!);
        for (const value of values) {
          const resolved = value.startsWith(".") ? resolveRuntimeModule(value, absolute, options)?.resolvedFileName : undefined;
          const targets = fixtures.get(stem(value)) ?? [];
          for (const target of targets) if (!resolved || resolve(root, target) === resolved) edge(file, target);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
  };
  for (const test of tests) visit(test);
  return { tests, reverse, unresolved };
}

/** Cycles are finite; helpers need not themselves be runnable test files. */
export function unitImportOwners(graph: UnitImportGraph, inputs: readonly string[]): string[] {
  const seen = new Set(inputs), pending = [...inputs];
  for (let i = 0; i < pending.length; i++) for (const owner of graph.reverse.get(pending[i]!) ?? []) {
    if (!seen.has(owner)) { seen.add(owner); pending.push(owner); }
  }
  return graph.tests.filter(file => seen.has(file));
}

export function selectUnitImportConsumers(graph: UnitImportGraph, changed: readonly string[]): {
  tests: string[]; fallbackTests: string[];
} {
  const fallbackTests = unitImportOwners(graph, [...graph.unresolved.keys()]);
  return { tests: [...new Set([...unitImportOwners(graph, changed), ...fallbackTests])].sort(), fallbackTests };
}

/** Preserve the manifest/root floor and all categories; only unit inventory grows. */
export function addUnitImportConsumers(plan: CheckPlan, root: string, graph?: UnitImportGraph): CheckPlan {
  if (plan.global || !plan.local.fullTests) return plan;
  const roots = ["tests", ...plan.affected.map(dir => `packages/${dir}`)].filter(path => existsSync(join(root, path)));
  const floor = plan.unitTests ?? discoverTests(root, roots);
  const discovered = new Set(graph?.tests ?? discoverTests(root, ["packages", "tests"].filter(path => existsSync(join(root, path)))));
  if (plan.unitTests && (!floor.length || new Set(floor).size !== floor.length || floor.some(file => !discovered.has(file))))
    throw new Error("Invalid explicit unit inventory before consumer expansion");
  let consumers: string[];
  try { consumers = selectUnitImportConsumers(graph ?? discoverUnitImports(root), plan.changed).tests; }
  catch {
    // No trustworthy graph means complete UNIT discovery, never an empty skip
    // or changes to unrelated browser/runtime/packaging category ownership.
    consumers = [...discovered];
  }
  // Synthetic fixtures may not contain the curated fast groups. They are not
  // executed here; only actual discovered inputs can enter an explicit inventory.
  const selected = [...new Set([...floor, ...consumers, ...plan.tests.filter(file => discovered.has(file))])].sort();
  if (selected.length === floor.length && selected.every(file => floor.includes(file))) return plan;
  return { ...plan, unitTests: selected };
}
