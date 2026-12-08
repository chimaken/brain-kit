/** Additive unit proof inputs; unresolved imports select their runnable owners. */
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import type { CheckPlan, Workspace } from "./ci-plan";
import { git } from "./lib/git";
import { resolveRuntimeModule } from "./runtime-module-resolution";
import { discoverTests, TEST_ROOTS, TOOLING_ROOT } from "./test-shards";

export interface UnitIndirectInput {
  /** Exact call/template expression: a source edit invalidates its declaration. */
  expression: string;
  /** Nonempty verified repository targets (files or directories). */
  targets: string[];
  /** Exact lexical function path disambiguates identical expressions. */
  scope?: string;
}

export interface UnitInputDeclaration {
  owner: string;
  inputs: UnitIndirectInput[];
}

export interface UnitImportGraph {
  tests: string[];
  /** Dependency -> immediate consumers, including statically named fixture scripts. */
  reverse: Map<string, Set<string>>;
  /** Declared directory -> immediate owners (so new/changed descendants select their owners). */
  directoryReverse: Map<string, Set<string>>;
  unresolved: Map<string, string[]>;
  /** Manifest-level declaration errors (malformed JSON, invalid/unused owner): fail closed to all tests. */
  declarationErrors: string[];
}

export const UNIT_PROOF_INPUTS_PATH = "scripts/unit-proof-inputs.json";

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const sourceExtension = /\.[cm]?[jt]sx?$/i;
const computedSourceTail = /^[^\s"'`]*\.[cm]?[jt]sx?$/i;
const options: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
  customConditions: ["bun"],
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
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
    if (node.kind === ts.SyntaxKind.ImportKeyword) {
      unsafe = true;
      return;
    }
    if (ts.isMetaProperty(node)) {
      const parent = node.parent;
      const isStaticPathMeta =
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        /^(?:dir|url|file|path)$/.test(parent.name.text);
      if (!isStaticPathMeta) {
        unsafe = true;
        return;
      }
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isPropertyKey =
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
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
  else
    for (const element of name.elements) {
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
  return [...names].map((name) => ({ name, safe }));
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
      if (
        node.initializer &&
        ts.isVariableDeclarationList(node.initializer) &&
        !(node.initializer.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
      ) {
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
  if (
    ts.isForStatement(container) ||
    ts.isForInStatement(container) ||
    ts.isForOfStatement(container)
  ) {
    if (container.initializer && ts.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) {
        for (const entry of bindingNamesFromDeclaration(decl)) record(entry.name, entry.safe);
      }
    }
  }
  if (
    ts.isBlock(container) ||
    ts.isSourceFile(container) ||
    ts.isModuleBlock(container) ||
    ts.isCaseClause(container) ||
    ts.isDefaultClause(container)
  ) {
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
    if (
      ts.isBlock(current) ||
      ts.isFunctionLike(current) ||
      ts.isForStatement(current) ||
      ts.isForInStatement(current) ||
      ts.isForOfStatement(current) ||
      ts.isCatchClause(current) ||
      ts.isCaseClause(current) ||
      ts.isDefaultClause(current) ||
      ts.isSourceFile(current)
    ) {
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
    if (
      ts.isCallExpression(child) &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === "eval"
    ) {
      unsafe = true;
      return;
    }
    if (
      ts.isBinaryExpression(child) &&
      child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(child.left) &&
      child.left.text === "module"
    ) {
      unsafe = true;
      return;
    }
    ts.forEachChild(child, check);
  };
  check(ast);
  return !unsafe;
}

function lexicalScope(node: ts.Node): string {
  const names: string[] = [];
  for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name) names.unshift(parent.name.text);
    else if (ts.isMethodDeclaration(parent) && ts.isIdentifier(parent.name))
      names.unshift(parent.name.text);
    else if (
      (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
      ts.isVariableDeclaration(parent.parent) &&
      ts.isIdentifier(parent.parent.name)
    )
      names.unshift(parent.parent.name.text);
  }
  return names.join("/");
}

function staticResolveBase(
  expr: ts.Expression,
  ast: ts.SourceFile,
  root: string,
  absolute: string,
): string | undefined {
  let candidate: string | undefined;
  if (expr.getText(ast) === "import.meta.dir") {
    candidate = dirname(absolute);
  } else if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const fn = expr.expression.text;
    if (
      (fn === "join" || fn === "resolve") &&
      expr.arguments.length === 2 &&
      expr.arguments[0]!.getText(ast) === "import.meta.dir" &&
      ts.isStringLiteralLike(expr.arguments[1]!)
    ) {
      candidate = resolve(dirname(absolute), expr.arguments[1]!.text);
    } else if (
      fn === "resolve" &&
      expr.arguments.length === 1 &&
      ts.isStringLiteralLike(expr.arguments[0]!)
    ) {
      candidate = resolve(root, expr.arguments[0]!.text);
    }
  }
  if (!candidate) return undefined;
  const norm = inside(root, candidate);
  if (!norm || norm.startsWith("node_modules/") || norm === "node_modules") return undefined;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isDirectory() || realpathSync(candidate) !== candidate) return undefined;
    return candidate;
  } catch {
    return undefined;
  }
}

function isSafeNodeModuleImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings))
    return false;
  if (!clause.namedBindings.elements.length) return false;
  return clause.namedBindings.elements.every(
    (el) =>
      !el.propertyName && (el.name.text === "builtinModules" || el.name.text === "createRequire"),
  );
}

function readContentText(
  root: string,
  relPath: string,
  view?: Pick<TreeViewLike, "content">,
): string {
  if (!view) return readFileSync(resolve(root, relPath), "utf8");
  const raw = view.content(relPath);
  return typeof raw === "string" ? raw : raw.toString("utf8");
}

function loadUnitDeclarations(
  root: string,
  view?: Pick<TreeViewLike, "content">,
): { declarations: UnitInputDeclaration[]; errors: string[] } {
  const manifestPath = resolve(root, UNIT_PROOF_INPUTS_PATH);
  if (!existsSync(manifestPath)) return { declarations: [], errors: [] };
  try {
    if (
      inside(root, manifestPath) !== UNIT_PROOF_INPUTS_PATH ||
      realpathSync(manifestPath) !== manifestPath ||
      !(lstatSync(manifestPath).mode & 0o444) ||
      !lstatSync(manifestPath).isFile()
    ) {
      return {
        declarations: [],
        errors: [`Invalid unit declarations manifest: ${UNIT_PROOF_INPUTS_PATH}`],
      };
    }
    const parsed = JSON.parse(readContentText(root, UNIT_PROOF_INPUTS_PATH, view));
    if (!Array.isArray(parsed)) {
      return {
        declarations: [],
        errors: [`Unit declarations manifest must be a JSON array: ${UNIT_PROOF_INPUTS_PATH}`],
      };
    }
    return { declarations: parsed as UnitInputDeclaration[], errors: [] };
  } catch (error) {
    return {
      declarations: [],
      errors: [
        `Failed to read unit declarations manifest: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

/** A new graph per planning invocation: no stale working-tree or dependency cache. */
export function discoverUnitImports(
  root: string,
  explicitDeclarations?: readonly UnitInputDeclaration[],
  view?: Pick<TreeViewLike, "content">,
): UnitImportGraph {
  root = realpathSync(root);
  const roots = TEST_ROOTS.filter((path) => existsSync(join(root, path)));
  const tests = discoverTests(root, roots),
    leaves = new Set(tests);
  const reverse = new Map<string, Set<string>>(),
    directoryReverse = new Map<string, Set<string>>();
  const unresolved = new Map<string, string[]>();
  const loaded =
    explicitDeclarations === undefined
      ? loadUnitDeclarations(root, view)
      : { declarations: [...explicitDeclarations], errors: [] };
  const declarationErrors = [...loaded.errors];
  const declared = new Map<string, Map<string, UnitIndirectInput>>();
  const inputKey = (input: UnitIndirectInput) =>
    input.scope ? `${input.scope}\0${input.expression}` : input.expression;
  const unknown = (file: string, reason: string) => {
    const reasons = unresolved.get(file) ?? [];
    if (!reasons.includes(reason)) reasons.push(reason);
    unresolved.set(file, reasons);
  };
  for (const declaration of loaded.declarations) {
    if (
      !declaration ||
      typeof declaration.owner !== "string" ||
      !sourceExtension.test(declaration.owner) ||
      !Array.isArray(declaration.inputs) ||
      declared.has(declaration.owner)
    ) {
      declarationErrors.push(`Invalid declaration owner: ${declaration?.owner}`);
      continue;
    }
    const ownerAbs = resolve(root, declaration.owner);
    let validOwner = false;
    try {
      validOwner =
        inside(root, ownerAbs) === declaration.owner &&
        realpathSync(ownerAbs) === ownerAbs &&
        (lstatSync(ownerAbs).mode & 0o444) !== 0 &&
        lstatSync(ownerAbs).isFile();
    } catch {
      validOwner = false;
    }
    if (!validOwner) {
      declarationErrors.push(`Invalid declaration owner: ${declaration.owner}`);
      continue;
    }
    const inputs = new Map<string, UnitIndirectInput>();
    for (const input of declaration.inputs) {
      if (
        !input ||
        typeof input.expression !== "string" ||
        !input.expression.trim() ||
        !Array.isArray(input.targets) ||
        !input.targets.length ||
        (input.scope !== undefined &&
          (typeof input.scope !== "string" ||
            !/^[A-Za-z_$][\w$]*(?:\/[A-Za-z_$][\w$]*)*$/.test(input.scope))) ||
        input.targets.some(
          (target) =>
            typeof target !== "string" || !target.trim() || resolve(root, target) === ownerAbs,
        ) ||
        new Set(input.targets).size !== input.targets.length ||
        inputs.has(inputKey(input))
      ) {
        unknown(
          declaration.owner,
          `Invalid declaration input: ${input?.expression ?? "<unknown>"}`,
        );
        continue;
      }
      inputs.set(inputKey(input), input);
    }
    declared.set(declaration.owner, inputs);
  }
  const fixtures = new Map<string, string[]>();
  // Named spawned/file-read helpers are inputs too. Basename collisions add all
  // candidates; this is conservative ownership, not arbitrary expression evaluation.
  const inventory = (path: string) => {
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.toLowerCase() === "node_modules") continue;
      const file = `${path}/${entry.name}`;
      if (entry.isDirectory()) inventory(file);
      else if (
        sourceExtension.test(file) &&
        !leaves.has(file) &&
        /^(?:tests\/|packages\/[^/]+\/tests\/)/.test(file)
      ) {
        const key = stem(file),
          values = fixtures.get(key) ?? [];
        values.push(file);
        fixtures.set(key, values);
      }
    }
  };
  for (const path of roots) inventory(path);
  const visited = new Set<string>();
  const input = (owner: string, target: string) => {
    const consumers = reverse.get(target) ?? new Set<string>();
    consumers.add(owner);
    reverse.set(target, consumers);
  };
  const directoryInput = (owner: string, dir: string) => {
    const consumers = directoryReverse.get(dir) ?? new Set<string>();
    consumers.add(owner);
    directoryReverse.set(dir, consumers);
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
  const applyTarget = (owner: string, target: string) => {
    const absolute = resolve(root, target);
    const normalized = inside(root, absolute);
    if (!normalized || normalized === "node_modules" || normalized.startsWith("node_modules/")) {
      unknown(owner, `Declared input escapes repository: ${target}`);
      return;
    }
    let stat;
    try {
      stat = lstatSync(absolute);
      if (realpathSync(absolute) !== absolute || !(stat.mode & 0o444)) {
        unknown(owner, `Declared input is unreadable or symbolic: ${target}`);
        return;
      }
    } catch {
      unknown(owner, `Missing declared input: ${target}`);
      return;
    }
    if (stat.isDirectory()) {
      directoryInput(owner, normalized);
      const walkDir = (dirRel: string) => {
        for (const entry of readdirSync(join(root, dirRel), { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        )) {
          if (entry.name === ".git" || entry.name.toLowerCase() === "node_modules") continue;
          const childRel = `${dirRel}/${entry.name}`;
          const childAbs = resolve(root, childRel);
          try {
            const childStat = lstatSync(childAbs);
            if (realpathSync(childAbs) !== childAbs || !(childStat.mode & 0o444)) {
              unknown(
                owner,
                `Declared directory contains unreadable or symbolic input: ${childRel}`,
              );
              continue;
            }
            if (childStat.isDirectory()) walkDir(childRel);
            else if (childStat.isFile()) edge(owner, childRel);
            else unknown(owner, `Declared directory contains unsupported input: ${childRel}`);
          } catch {
            unknown(owner, `Unreadable declared directory entry: ${childRel}`);
          }
        }
      };
      walkDir(normalized);
      return;
    }
    if (stat.isFile()) {
      edge(owner, normalized);
      return;
    }
    unknown(owner, `Unsupported declared input: ${target}`);
  };
  const visit = (file: string) => {
    if (visited.has(file)) return;
    visited.add(file);
    const absolute = resolve(root, file);
    let source: string;
    try {
      if (
        inside(root, absolute) !== file ||
        realpathSync(absolute) !== absolute ||
        !(lstatSync(absolute).mode & 0o444) ||
        !lstatSync(absolute).isFile()
      ) {
        unknown(file, "Unsupported, unreadable or symbolic input");
        return;
      }
      if (!sourceExtension.test(file)) return;
      source = readContentText(root, file, view);
    } catch {
      unknown(file, "Missing or unreadable input");
      return;
    }
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    if (
      (ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics
        .length
    )
      unknown(file, "Invalid source");
    const ownerDeclarations = declared.get(file);
    const uses = new Set<string>(),
      sites = new Set<string>();
    const covered = new Set<ts.Node>();
    const markSubtreeCovered = (node: ts.Node) => {
      covered.add(node);
      ts.forEachChild(node, markSubtreeCovered);
    };
    const declarationAt = (node: ts.Node): UnitIndirectInput | undefined => {
      if (!ownerDeclarations) return undefined;
      const expression = node.getText(ast);
      const general = ownerDeclarations.get(expression);
      const scoped = ownerDeclarations.get(`${lexicalScope(node)}\0${expression}`);
      if (general && scoped) {
        unknown(file, `Ambiguous declaration scope: ${expression}`);
        return undefined;
      }
      return scoped ?? general;
    };
    const matchDeclaration = (node: ts.Node): boolean => {
      const declaration = declarationAt(node);
      if (!declaration) return false;
      const key = inputKey(declaration);
      if (sites.has(key)) {
        unknown(file, `Ambiguous declaration site: ${declaration.expression}`);
        return false;
      }
      sites.add(key);
      uses.add(key);
      for (const target of declaration.targets) applyTarget(file, target);
      return true;
    };
    const imported = (
      specifier: string,
      typeOnly = false,
      fromFile = absolute,
      allowNodeModule = false,
    ) => {
      // Module namespaces/defaults, destructuring, re-exports and dynamic
      // access can all expose createRequire/Module._load. Without evaluating
      // that dataflow, retain this source's runnable owners conservatively.
      if (!typeOnly && !allowNodeModule && (specifier === "module" || specifier === "node:module"))
        unknown(file, "Unsupported module loader access");
      if (builtins.has(specifier) || specifier.startsWith("bun:")) return;
      const fromRel = inside(root, fromFile) ?? file;
      scopes(file, fromRel);
      const result = typeOnly
        ? ts.resolveModuleName(specifier, fromFile, options, ts.sys).resolvedModule
        : resolveRuntimeModule(specifier, fromFile, options);
      if (!result) {
        const asset = specifier.startsWith(".")
          ? resolve(dirname(fromFile), specifier.split("?")[0]!)
          : "";
        const target = asset && inside(root, asset);
        if (target && existsSync(asset)) edge(file, target);
        else unknown(file, `Unresolved import: ${specifier}`);
        return;
      }
      const target = inside(root, result.resolvedFileName);
      if (
        target?.split("/").includes("node_modules") ||
        (!target &&
          result.isExternalLibraryImport &&
          !specifier.startsWith("@schlessera/") &&
          !specifier.startsWith("."))
      )
        return;
      if (!target) {
        unknown(file, `External source import: ${specifier}`);
        return;
      }
      edge(file, target);
    };
    const walk = (node: ts.Node) => {
      if (covered.has(node)) return;
      if (ts.isImportTypeNode(node)) {
        if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
          imported(node.argument.literal.text, true);
        else unknown(file, "Unsupported import type");
      }
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const isTypeOnly = ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly === true
          : node.isTypeOnly;
        const safeNodeModule =
          ts.isImportDeclaration(node) &&
          !isTypeOnly &&
          (node.moduleSpecifier.text === "module" || node.moduleSpecifier.text === "node:module") &&
          isSafeNodeModuleImport(node);
        imported(node.moduleSpecifier.text, isTypeOnly, absolute, safeNodeModule);
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        const value = node.moduleReference.expression;
        if (value && ts.isStringLiteralLike(value)) imported(value.text, node.isTypeOnly);
        else unknown(file, "Unsupported import assignment");
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          /^(?:require|require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(
            node.expression.getText(ast),
          ))
      ) {
        const callee = node.expression.getText(ast);
        const value = node.arguments[0];
        if (
          callee === "Bun.resolveSync" &&
          node.arguments.length === 2 &&
          value &&
          ts.isStringLiteralLike(value)
        ) {
          const baseDir = staticResolveBase(node.arguments[1]!, ast, root, absolute);
          if (baseDir) {
            imported(value.text, false, join(baseDir, "package.json"));
            ts.forEachChild(node, walk);
            return;
          }
        }
        if (matchDeclaration(node)) {
          markSubtreeCovered(node);
          return;
        }
        if (
          node.arguments.length > 1 &&
          /^(?:require\.resolve|import\.meta\.resolve|Bun\.resolveSync)$/.test(callee)
        )
          unknown(file, "Unsupported custom resolution base");
        if (value && ts.isStringLiteralLike(value)) imported(value.text);
        else unknown(file, `Computed import: ${node.getText(ast)}`);
      }
      if (
        ts.isIdentifier(node) &&
        node.text === "require" &&
        !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node &&
          node.parent.name.text === "resolve"
        )
      )
        unknown(file, "Unsupported require alias");
      if (
        ts.isImportSpecifier(node) &&
        (node.propertyName ?? node.name).text === "createRequire" &&
        node.name.text !== "createRequire"
      )
        unknown(file, "Unsupported require factory alias");
      if (
        ts.isIdentifier(node) &&
        node.text === "createRequire" &&
        !ts.isImportSpecifier(node.parent) &&
        !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
        !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      )
        unknown(file, "Unsupported require factory alias");
      if (
        ts.isCallExpression(node) &&
        /^(?:createRequire|import\.meta\.glob)$/.test(node.expression.getText(ast))
      ) {
        const callee = node.expression.getText(ast);
        const parent = node.parent;
        const outerDirectCall =
          callee === "createRequire" && ts.isCallExpression(parent) && parent.expression === node
            ? parent
            : undefined;
        const outerResolveCall =
          callee === "createRequire" &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === "resolve" &&
          ts.isCallExpression(parent.parent) &&
          parent.parent.expression === parent
            ? parent.parent
            : undefined;
        const outer = outerDirectCall ?? outerResolveCall;
        if (
          callee === "createRequire" &&
          outer &&
          node.arguments.length === 1 &&
          node.arguments[0]!.getText(ast) === "import.meta.url" &&
          outer.arguments.length === 1 &&
          ts.isStringLiteralLike(outer.arguments[0]!)
        ) {
          imported(outer.arguments[0]!.text);
          markSubtreeCovered(outer);
          return;
        }
        if ((outer && matchDeclaration(outer)) || matchDeclaration(node)) {
          markSubtreeCovered(outer && declarationAt(outer) ? outer : node);
          return;
        }
        unknown(file, "Runtime-selected loader");
      }
      if (
        (ts.isIdentifier(node) && (node.text === "Bun" || node.text === "module")) ||
        (ts.isMetaProperty(node) && node.getText(ast) === "import.meta")
      ) {
        const parent = node.parent;
        const object = node.getText(ast);
        const property =
          ts.isPropertyAccessExpression(parent) && parent.expression === node
            ? parent.name.text
            : undefined;
        const directCall =
          ts.isCallExpression(parent.parent) && parent.parent.expression === parent;
        const indirectObject =
          (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
          (ts.isElementAccessExpression(parent) && parent.expression === node) ||
          (ts.isCallExpression(parent) && parent.arguments.some((argument) => argument === node)) ||
          ts.isParenthesizedExpression(parent);
        const resolver = property && /^(?:resolve|resolveSync|require)$/.test(property);
        const supportedCall =
          directCall && (object === "Bun" ? property === "resolveSync" : property === "resolve");
        if (
          object === "module"
            ? (property && /^(?:require|createRequire|_load|constructor)$/.test(property)) ||
              (indirectObject && !isSafeLocalModuleBinding(node as ts.Identifier, ast))
            : indirectObject || (resolver && !supportedCall)
        )
          unknown(file, "Unsupported loader object or resolver alias");
      }
      if (
        /^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/.test(file) &&
        ((ts.isTemplateExpression(node) &&
          computedSourceTail.test(node.templateSpans.at(-1)!.literal.text)) ||
          (ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
            ts.isStringLiteralLike(node.right) &&
            computedSourceTail.test(node.right.text)))
      ) {
        if (matchDeclaration(node)) {
          markSubtreeCovered(node);
          return;
        }
        unknown(file, "Computed source/fixture reference");
      }
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)) &&
        /^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/.test(file) &&
        !ts.isImportDeclaration(node.parent) &&
        !ts.isExportDeclaration(node.parent) &&
        !ts.isExternalModuleReference(node.parent)
      ) {
        // Fixed names also occur in shell payloads or extension-appending helpers.
        // This never evaluates interpolations; ambiguous names retain all matches.
        const values = /^[./\w-]+$/.test(node.text)
          ? [node.text]
          : [...node.text.matchAll(/(?:^|[\s"'`])([./\w-]+\.[cm]?[jt]sx?)(?=$|[\s"'`?])/g)].map(
              (match) => match[1]!,
            );
        for (const value of values) {
          const resolved = value.startsWith(".")
            ? resolveRuntimeModule(value, absolute, options)?.resolvedFileName
            : undefined;
          const targets = fixtures.get(stem(value)) ?? [];
          for (const target of targets)
            if (!resolved || resolve(root, target) === resolved) edge(file, target);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
    for (const [key, declaration] of ownerDeclarations ?? []) {
      if (!uses.has(key)) unknown(file, `Stale declaration: ${declaration.expression}`);
    }
  };
  for (const test of tests) visit(test);
  for (const owner of declared.keys()) {
    if (!visited.has(owner)) declarationErrors.push(`Unused declaration owner: ${owner}`);
  }
  return { tests, reverse, directoryReverse, unresolved, declarationErrors };
}

/** Cycles are finite; helpers need not themselves be runnable test files. */
export function unitImportOwners(graph: UnitImportGraph, inputs: readonly string[]): string[] {
  const seen = new Set(inputs),
    pending = [...inputs];
  for (const input of inputs) {
    for (const [dir, owners] of graph.directoryReverse ?? []) {
      if (dir === "." || input === dir || input.startsWith(dir + "/")) {
        for (const owner of owners)
          if (!seen.has(owner)) {
            seen.add(owner);
            pending.push(owner);
          }
      }
    }
  }
  for (let i = 0; i < pending.length; i++)
    for (const owner of graph.reverse.get(pending[i]!) ?? []) {
      if (!seen.has(owner)) {
        seen.add(owner);
        pending.push(owner);
      }
    }
  return graph.tests.filter((file) => seen.has(file));
}

export function selectUnitImportConsumers(
  graph: UnitImportGraph,
  changed: readonly string[],
): {
  tests: string[];
  fallbackTests: string[];
} {
  const fallbackTests = graph.declarationErrors?.length
    ? [...graph.tests]
    : unitImportOwners(graph, [...graph.unresolved.keys()]);
  return {
    tests: [...new Set([...unitImportOwners(graph, changed), ...fallbackTests])].sort(),
    fallbackTests,
  };
}

interface TreeViewLike {
  listed(): readonly string[];
  content(path: string): string | Buffer;
}

function defaultTreeView(root: string): TreeViewLike {
  let cached: string[] | undefined;
  const contents = new Map<string, string | Buffer>();
  return {
    listed() {
      if (cached) return cached;
      const tracked = git(root, ["ls-files", "-z"], { error: "Cannot list repository files: " })
        .split("\0")
        .filter(Boolean);
      const others = git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
        .split("\0")
        .filter(Boolean);
      return (cached = [...new Set([...tracked, ...others])]);
    },
    content(path: string) {
      let value = contents.get(path);
      if (value === undefined) {
        const full = join(root, path);
        if (lstatSync(full).isSymbolicLink()) value = readlinkSync(full);
        else {
          const bytes = readFileSync(full);
          value = bytes.indexOf(0) === -1 ? bytes.toString("utf8") : bytes;
        }
        contents.set(path, value);
      }
      return value;
    },
  };
}

function readPackageNames(
  root: string,
  packages?: readonly Workspace[],
  view?: Pick<TreeViewLike, "content">,
): Map<string, string> {
  const names = new Map<string, string>();
  if (packages) {
    for (const pkg of packages) names.set(pkg.dir, pkg.name);
    return names;
  }
  const packagesDir = join(root, "packages");
  if (!existsSync(packagesDir)) return names;
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const relPath = `packages/${entry.name}/package.json`;
    const manifestPath = join(root, relPath);
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readContentText(root, relPath, view)) as { name?: string };
    if (typeof manifest.name === "string") names.set(entry.name, manifest.name);
  }
  return names;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface RootTestIndex {
  listed: Set<string>;
  testAreaPaths: string[];
  references: Map<string, Set<string>>;
  imports: Map<string, Set<string>>;
}

const rootTestIndexCache = new WeakMap<TreeViewLike, RootTestIndex>();

function buildRootTestIndex(resolvedRoot: string, tree: TreeViewLike): RootTestIndex {
  const cached = rootTestIndexCache.get(tree);
  if (cached) return cached;
  const paths = tree.listed();
  const listed = new Set(paths);
  for (const path of paths) {
    const full = join(resolvedRoot, path),
      stat = lstatSync(full);
    if (!stat.isFile() && !stat.isSymbolicLink())
      throw new Error(`Unknown consumer input: ${path}`);
    const target = realpathSync(full);
    const rel = relative(resolvedRoot, target);
    if (rel.startsWith("..") || !rel || isAbsolute(rel))
      throw new Error(`Escaping consumer input: ${path}`);
    if (!(lstatSync(target).mode & 0o444)) throw new Error(`Unreadable consumer input: ${path}`);
    if (!stat.isSymbolicLink()) closeSync(openSync(full, "r"));
  }
  const testAreaPaths = paths.filter((path) => path.startsWith("tests/"));
  const names = new Set(testAreaPaths.map((path) => basename(path)));
  const stems = new Set([...names].map((name) => name.replace(/\.[^. /]+$/, "")));
  const references = new Map<string, Set<string>>();
  const imports = new Map<string, Set<string>>();
  for (const path of testAreaPaths) {
    const raw = tree.content(path);
    const content = typeof raw === "string" ? raw : "";
    for (const literal of content.matchAll(/["'`]([^"'`\r\n]+)["'`]/g)) {
      const name = basename(literal[1]!);
      if (!stems.has(name)) continue;
      const owners = imports.get(name) ?? new Set<string>();
      owners.add(path);
      imports.set(name, owners);
    }
    for (const token of content.matchAll(/[A-Za-z0-9_@.-]+/g)) {
      const key = token[0].replace(/^[.]+|[.]+$/g, "");
      if (!key || !names.has(key)) continue;
      const owners = references.get(key) ?? new Set<string>();
      owners.add(path);
      references.set(key, owners);
    }
  }
  const index = { listed, testAreaPaths, references, imports };
  rootTestIndexCache.set(tree, index);
  return index;
}

/** Conservative reverse reference closure for root `tests/` on package PRs (#5179 Option 2A).
 * Fails closed to all root tests on non-git fixtures, deleted/missing changed paths,
 * escaping symlinks, or any unreadable listed file. */
export function rootPackageTestConsumers(
  root: string,
  changed: readonly string[],
  affected: readonly string[],
  rootTests: readonly string[],
  packages?: readonly Workspace[],
  view?: TreeViewLike,
): string[] {
  if (!rootTests.length) return [];
  if (!existsSync(join(root, ".git"))) return [...rootTests];
  try {
    const resolvedRoot = realpathSync(root);
    const tree = view ?? defaultTreeView(resolvedRoot);
    const { listed, testAreaPaths, references, imports } = buildRootTestIndex(resolvedRoot, tree);
    for (const path of changed) {
      if (!listed.has(path)) throw new Error(`Missing changed package input: ${path}`);
    }
    const pkgNames = readPackageNames(resolvedRoot, packages, tree);
    const patterns: RegExp[] = [];
    for (const dir of affected) {
      patterns.push(new RegExp(`packages/${escapeRegex(dir)}(?![A-Za-z0-9_-])`));
      const pkgName = pkgNames.get(dir);
      if (pkgName) patterns.push(new RegExp(`${escapeRegex(pkgName)}(?![A-Za-z0-9_-])`));
    }
    for (const file of changed) {
      if (!file.startsWith("packages/")) continue;
      patterns.push(new RegExp(escapeRegex(file)));
      const withoutExt = file.replace(/\.[^. /]+$/, "");
      if (withoutExt !== file)
        patterns.push(new RegExp(`${escapeRegex(withoutExt)}(?![A-Za-z0-9_/-])`));
    }
    if (!patterns.length) return [];
    const rootTestSet = new Set(rootTests);
    const text = (path: string) => {
      const content = tree.content(path);
      return typeof content === "string" ? content : "";
    };
    const seeds: string[] = [];
    for (const path of testAreaPaths) {
      const content = text(path);
      if (patterns.some((pattern) => pattern.test(content))) seeds.push(path);
    }
    if (!seeds.length) return [];
    const closure = new Set(seeds);
    const pending = [...seeds];
    for (let i = 0; i < pending.length; i++) {
      const dependency = pending[i]!;
      if (
        /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(dependency) &&
        !/(?:\bmodule\.exports\b|\bexports\.|\bexport\s+(?:\{|\*|(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)|default))/m.test(
          text(dependency),
        )
      ) {
        continue;
      }
      const name = basename(dependency);
      const owners = new Set([
        ...(references.get(name) ?? []),
        ...(imports.get(name.replace(/\.[^. /]+$/, "")) ?? []),
      ]);
      for (const owner of owners) {
        if (closure.has(owner)) continue;
        closure.add(owner);
        pending.push(owner);
      }
    }
    return [...closure].filter((path) => rootTestSet.has(path)).sort();
  } catch {
    return [...rootTests];
  }
}

/** Preserve the affected package floor and all categories; scope root tests via imports,
 * reverse reference closure and always-on fast invariants (#5179 Option 2A). */
export function addUnitImportConsumers(
  plan: CheckPlan,
  root: string,
  graph?: UnitImportGraph,
  packages?: readonly Workspace[],
  view?: TreeViewLike,
): CheckPlan {
  if (plan.global || !plan.local.fullTests) return plan;
  const packageRoots = plan.affected
    .map((dir) => `packages/${dir}`)
    .filter((path) => existsSync(join(root, path)));
  const defaultRoots = ["tests", ...packageRoots].filter((path) => existsSync(join(root, path)));
  const defaultInventory = discoverTests(root, defaultRoots);
  const discovered = new Set(graph?.tests ?? discoverTests(root, TEST_ROOTS));
  let floor: string[];
  if (plan.unitTests) {
    floor = plan.unitTests;
    if (
      !floor.length ||
      new Set(floor).size !== floor.length ||
      floor.some((file) => !discovered.has(file))
    )
      throw new Error("Invalid explicit unit inventory before consumer expansion");
  } else {
    const packageFloor = discoverTests(root, packageRoots);
    const allRootTests = existsSync(join(root, "tests")) ? discoverTests(root, ["tests"]) : [];
    const rootFloor = rootPackageTestConsumers(
      root,
      plan.changed,
      plan.affected,
      allRootTests,
      packages,
      view,
    );
    floor = [...packageFloor, ...rootFloor];
  }
  let consumers: string[];
  // A package change never selects the tooling root's tests through the graph (#5258); they run in global plans.
  try {
    consumers = selectUnitImportConsumers(
      graph ?? discoverUnitImports(root, undefined, view),
      plan.changed,
    ).tests.filter((file) => !file.startsWith(`${TOOLING_ROOT}/`));
  } catch {
    // No trustworthy graph means complete UNIT discovery, never an empty skip
    // or changes to unrelated browser/runtime/packaging category ownership.
    consumers = [...discovered];
  }
  // Synthetic fixtures may not contain the curated fast groups. They are not
  // executed here; only actual discovered inputs can enter an explicit inventory.
  // The plan's own fast tooling tests are among them: verify leaves them to unit proof when it is selected.
  const selected = [
    ...new Set([...floor, ...consumers, ...plan.tests.filter((file) => discovered.has(file))]),
  ].sort();
  if (!selected.length) return plan;
  if (
    !plan.unitTests &&
    selected.length === defaultInventory.length &&
    selected.every((file, i) => file === defaultInventory[i])
  )
    return plan;
  if (
    plan.unitTests &&
    selected.length === floor.length &&
    selected.every((file) => floor.includes(file))
  )
    return plan;
  return { ...plan, unitTests: selected };
}
