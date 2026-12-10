/** Source-owned browser inputs for category selection. A changed file inside a
 * category's closure selects it; an edge this walk cannot resolve leaves the
 * closure unresolved, and `closureSelects` then keeps the planner's broad rule.
 * Nothing here pins source bytes: the audited bindings that resolved such
 * edges for proof retention were retired with it (#4107). */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { cssInputs } from "./css-inputs";
import { parseSource, resolveRuntime, resolveTypeOnly } from "./lib/plan-sources";
import { defaultBrowserProjects, normalizeInventory, type Spec } from "./proof-inputs";
import { watchdogMs } from "./test-deadlines";

export interface ContentView {
  content(path: string): string | Buffer;
}

type BrowserCategory = "browser" | "layout" | "endurance" | "captures";
interface IndirectInput {
  /** Exact call expression: a source edit invalidates its declaration. */
  expression: string;
  targets: string[];
  /** Exact lexical function path disambiguates identical expressions. */
  scope?: string;
  /** Only literal, bounded kernel identity observations; never repository data. */
  observation?: "linux-proc-self-identity";
}
export interface InputDeclaration {
  owner: string;
  inputs: IndirectInput[];
}
interface InputClosure {
  files: string[];
  directories?: string[];
  unresolved: string[];
}
const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const sourceExtension = /\.[cm]?[jt]sx?$/;
const readOperations = new Set([
  "readFile",
  "readFileSync",
  "readdir",
  "readdirSync",
  "readlink",
  "readlinkSync",
  "createReadStream",
  "open",
  "openSync",
  "opendir",
  "opendirSync",
  "access",
  "accessSync",
  "existsSync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "watch",
  "watchFile",
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);

function inside(root: string, file: string): string | undefined {
  const path = relative(root, file).replaceAll("\\", "/");
  return !path.startsWith("../") && !isAbsolute(path) ? path : undefined;
}
/** One stylesheet's or source's findings and the inputs it follows, each with its scan-only flag. */
interface FileAnalysis {
  unresolved: string[];
  follows: [target: string, scanOnly: boolean][];
}
/**
 * Per-file analyses shared by every closure of one plan (#5808). An analysis
 * reads only the file's name, its text through the plan's view and its own
 * declarations, which are part of the key, so the browser, layout, endurance
 * and capture closures, which walk largely the same files, analyze each once.
 * The view belongs to one plan: a later plan starts empty.
 */
const planAnalyses = new WeakMap<ContentView, Map<string, Map<string, FileAnalysis>>>();
function sharedAnalyses(view: ContentView, root: string): Map<string, FileAnalysis> {
  let roots = planAnalyses.get(view);
  if (!roots) planAnalyses.set(view, (roots = new Map()));
  let analyses = roots.get(root);
  if (!analyses) roots.set(root, (analyses = new Map()));
  return analyses;
}
/** No declaration can suppress an unresolved call: every declaration names real inputs. */
export function discoverInputClosure(
  root: string,
  entrypoints: readonly string[],
  declarations: readonly InputDeclaration[] = [],
  view?: ContentView,
): InputClosure {
  root = realpathSync(root);
  const readText = (relPath: string): string => {
    if (!view) return readFileSync(join(root, relPath), "utf8");
    const raw = view.content(relPath);
    return typeof raw === "string" ? raw : raw.toString("utf8");
  };
  const unresolved = new Set<string>(),
    files = new Set<string>(),
    directories = new Set<string>();
  const declared = new Map<string, Map<string, IndirectInput>>();
  const inputKey = (input: IndirectInput) =>
    input.scope ? `${input.scope}\0${input.expression}` : input.expression;
  for (const declaration of declarations) {
    if (
      !declaration ||
      typeof declaration.owner !== "string" ||
      !/\.(?:[cm]?[jt]sx?|css)$/.test(declaration.owner) ||
      !Array.isArray(declaration.inputs) ||
      declared.has(declaration.owner) ||
      !inside(root, resolve(root, declaration.owner)) ||
      !existsSync(join(root, declaration.owner))
    ) {
      unresolved.add(`Invalid declaration owner: ${declaration?.owner}`);
      continue;
    }
    const inputs = new Map<string, IndirectInput>();
    for (const input of declaration.inputs) {
      if (
        !input ||
        typeof input.expression !== "string" ||
        !Array.isArray(input.targets) ||
        (!input.targets.length && !input.observation) ||
        (input.observation !== undefined &&
          (input.observation !== "linux-proc-self-identity" || input.targets.length !== 0)) ||
        (input.scope !== undefined &&
          (typeof input.scope !== "string" ||
            !/^[A-Za-z_$][\w$]*(?:\/[A-Za-z_$][\w$]*)*$/.test(input.scope))) ||
        input.targets.some(
          (target) =>
            typeof target !== "string" ||
            resolve(root, target) === resolve(root, declaration.owner),
        ) ||
        new Set(input.targets).size !== input.targets.length ||
        inputs.has(inputKey(input))
      ) {
        unresolved.add(`Invalid declaration: ${declaration.owner}`);
        continue;
      }
      inputs.set(inputKey(input), input);
    }
    declared.set(declaration.owner, inputs);
  }
  const analyses = view ? sharedAnalyses(view, root) : new Map<string, FileAnalysis>();
  const visited = new Set<string>();
  const visit = (file: string, scanOnly = false) => {
    const absolute = resolve(root, file),
      normalized = inside(root, absolute);
    if (
      normalized === undefined ||
      normalized.startsWith("node_modules/") ||
      normalized === "node_modules"
    ) {
      unresolved.add(`Input escapes repository: ${file}`);
      return;
    }
    const key = `${scanOnly}:${normalized}`;
    if (visited.has(key)) return;
    visited.add(key);
    if (!existsSync(absolute)) {
      unresolved.add(`Missing input: ${normalized}`);
      return;
    }
    const real = inside(root, realpathSync(absolute));
    if (real !== normalized) {
      unresolved.add(`Unsupported symbolic input: ${normalized}`);
      return;
    }
    let entryStat;
    try {
      entryStat = lstatSync(absolute);
    } catch {
      unresolved.add(`Unreadable input: ${normalized}`);
      return;
    }
    if (!(entryStat.mode & 0o444)) {
      unresolved.add(`Unreadable input: ${normalized}`);
      return;
    }
    if (normalized) files.add(normalized);
    const stat = ts.sys.directoryExists(absolute);
    if (stat) {
      directories.add(normalized || ".");
      for (const entry of readdirSync(absolute).sort())
        visit(normalized ? `${normalized}/${entry}` : entry, scanOnly);
      return;
    }
    if (scanOnly) return; // Byte inventories: Tailwind text or exact mount-bound inputs.
    if (!file.endsWith(".css") && !sourceExtension.test(file)) return;
    const own = declared.get(normalized);
    const analysisKey = `${file}\0${normalized}\0${own ? JSON.stringify([...own]) : ""}`;
    let analysis = analyses.get(analysisKey);
    if (!analysis) analyses.set(analysisKey, (analysis = analyze(file, normalized, absolute, own)));
    for (const finding of analysis.unresolved) unresolved.add(finding);
    for (const [target, scan] of analysis.follows) visit(target, scan);
  };
  /** What one stylesheet or source contributes: its findings and the inputs it names. It
   * reads only its own name, text and declarations, never the walk's state. */
  function analyze(
    file: string,
    normalized: string,
    absolute: string,
    own: Map<string, IndirectInput> | undefined,
  ): FileAnalysis {
    const found: FileAnalysis = { unresolved: [], follows: [] };
    const report = (finding: string) => void found.unresolved.push(finding);
    const follow = (target: string, scanOnly = false) =>
      void found.follows.push([target, scanOnly]);
    if (file.endsWith(".css")) {
      let cssText: string;
      try {
        cssText = readText(normalized);
      } catch {
        report(`Unreadable input: ${normalized}`);
        return found;
      }
      const css = cssInputs(cssText);
      const uses = new Set<string>();
      if (css.unsupported) report(`Unsupported CSS/build inputs: ${normalized}`);
      for (const input of css.inputs) {
        const declaration =
          input.kind === "import" && !input.value?.startsWith(".")
            ? own?.get(input.expression)
            : undefined;
        if (declaration) {
          if (declaration.observation || declaration.scope)
            report(`Invalid CSS input declaration ${normalized}: ${input.expression}`);
          if (uses.has(input.expression))
            report(`Ambiguous declaration site ${normalized}: ${input.expression}`);
          uses.add(input.expression);
          for (const target of declaration.targets) follow(target);
        } else if (input.value?.startsWith(".")) {
          const target = relative(root, resolve(dirname(absolute), input.value));
          if (input.kind === "source" && !ts.sys.directoryExists(resolve(root, target)))
            report(`Missing CSS scan directory ${normalized}: ${input.value}`);
          else follow(target, input.kind === "source");
        } else report(`Undeclared CSS input ${normalized}: ${input.expression}`);
      }
      for (const [key, declaration] of own ?? [])
        if (!uses.has(key)) report(`Stale declaration ${normalized}: ${declaration.expression}`);
      return found;
    }
    if (!sourceExtension.test(file)) return found;
    let source: string;
    try {
      source = readText(normalized);
    } catch {
      report(`Unreadable input: ${normalized}`);
      return found;
    }
    const ast = parseSource(file, source);
    if (
      (ast as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics
        .length
    )
      report(`Invalid source: ${normalized}`);
    const uses = new Set<string>(),
      sites = new Set<string>();
    const aliases = new Map<string, string>(),
      namespaces = new Set<string>(),
      filesystemAliases = new Set<string>(),
      shadowedBindings = new Set<string>();
    for (const statement of ast.statements)
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text.replace(/^node:/, "");
        if (["fs", "fs/promises", "child_process"].includes(specifier)) {
          if (statement.importClause?.name) namespaces.add(statement.importClause.name.text);
          const bindings = statement.importClause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings))
            for (const element of bindings.elements) {
              aliases.set(element.name.text, element.propertyName?.text ?? element.name.text);
              if (specifier === "fs" || specifier === "fs/promises")
                filesystemAliases.add(element.name.text);
            }
        }
      }
    const edge = (specifier: string, typeOnly = false) => {
      if (builtins.has(specifier) || specifier.startsWith("bun:")) return;
      const result = typeOnly
        ? resolveTypeOnly(view, specifier, absolute)
        : resolveRuntime(view, specifier, absolute);
      if (!result) {
        // Bundler-owned assets are still repository inputs, even when TypeScript has no declaration.
        const asset = specifier.startsWith(".")
          ? resolve(dirname(absolute), specifier.split("?")[0]!)
          : "";
        if (asset && existsSync(asset)) {
          follow(relative(root, asset), typeOnly);
          return;
        }
        report(`Unresolved import ${normalized}: ${specifier}`);
        return;
      }
      const target = inside(root, result.resolvedFileName);
      if (
        target?.startsWith("node_modules/") ||
        (result.isExternalLibraryImport && !specifier.startsWith("@schlessera/"))
      )
        return;
      if (!target) {
        report(`External workspace input ${normalized}: ${specifier}`);
        return;
      }
      follow(target, typeOnly);
    };
    const lexicalScope = (node: ts.Node): string => {
      const names: string[] = [];
      for (let parent = node.parent; parent && !ts.isSourceFile(parent); parent = parent.parent) {
        if (ts.isFunctionDeclaration(parent) && parent.name) names.unshift(parent.name.text);
        else if (
          (ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) &&
          ts.isVariableDeclaration(parent.parent) &&
          ts.isIdentifier(parent.parent.name)
        )
          names.unshift(parent.parent.name.text);
      }
      return names.join("/");
    };
    const declarationAt = (node: ts.Node): IndirectInput | undefined => {
      const expression = node.getText(ast),
        candidates = own;
      const general = candidates?.get(expression),
        scoped = candidates?.get(`${lexicalScope(node)}\0${expression}`);
      if (general && scoped) {
        report(`Ambiguous declaration scope ${normalized}: ${expression}`);
        return undefined;
      }
      return scoped ?? general;
    };
    const collectBindings = (node: ts.Node) => {
      if (
        (ts.isVariableDeclaration(node) ||
          ts.isParameter(node) ||
          ts.isBindingElement(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
      )
        shadowedBindings.add(node.name.text);
      ts.forEachChild(node, collectBindings);
    };
    collectBindings(ast);
    const kernelObservation = (node: ts.Node, declaration: IndirectInput): boolean => {
      if (!declaration.observation) return false;
      if (
        !ts.isCallExpression(node) ||
        !node.arguments.length ||
        !ts.isStringLiteral(node.arguments[0]!)
      )
        return false;
      const name = node.expression.getText(ast);
      if (!filesystemAliases.has(name) || shadowedBindings.has(name)) return false;
      const callee = aliases.get(name);
      const path = node.arguments[0]!.text;
      return (
        ((callee === "readFileSync" || callee === "readFile") &&
          ["/proc/sys/kernel/random/boot_id", "/proc/self/status"].includes(path)) ||
        (["readlinkSync", "readlink", "statSync", "stat"].includes(callee ?? "") &&
          path === "/proc/self/ns/pid")
      );
    };
    // Result transformations can be declared exactly, but only along the
    // direct receiver chain of a recognised input call. An arbitrary outer
    // function cannot conceal unrelated input operations.
    const inputDeclarations = (node: ts.Node): IndirectInput[] => {
      const matches: IndirectInput[] = [];
      let current = node;
      for (;;) {
        const declaration = declarationAt(current);
        if (declaration) matches.push(declaration);
        const property = current.parent;
        if (
          !property ||
          !ts.isPropertyAccessExpression(property) ||
          property.expression !== current ||
          !ts.isCallExpression(property.parent) ||
          property.parent.expression !== property
        )
          break;
        current = property.parent;
      }
      return matches;
    };
    const walk = (node: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        /^(?:process|Bun)\.env$/.test(node.getText(ast)) &&
        !(
          (ts.isPropertyAccessExpression(node.parent) ||
            ts.isElementAccessExpression(node.parent)) &&
          node.parent.expression === node
        )
      )
        report(`Git-dependent execution input: ${normalized}`);
      if (
        (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        /^(?:process|Bun)\.env$/.test(node.expression.getText(ast))
      ) {
        const name = ts.isPropertyAccessExpression(node)
          ? node.name.text
          : node.argumentExpression && ts.isStringLiteral(node.argumentExpression)
            ? node.argumentExpression.text
            : undefined;
        if (!name || name.startsWith("GITHUB_"))
          report(`Git-dependent execution input: ${normalized}`);
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const expression = node.getText(ast);
        const matching = declarationAt(node);
        if (matching) {
          const key = inputKey(matching);
          if (sites.has(key)) report(`Ambiguous declaration site ${normalized}: ${expression}`);
          sites.add(key);
        }
      }
      if (
        ts.isIdentifier(node) &&
        aliases.has(node.text) &&
        readOperations.has(aliases.get(node.text)!)
      ) {
        const parent = node.parent;
        if (
          !ts.isImportSpecifier(parent) &&
          !(ts.isCallExpression(parent) && parent.expression === node)
        )
          report(`Unsupported input alias ${normalized}: ${node.text}`);
      }
      if (ts.isIdentifier(node) && namespaces.has(node.text)) {
        const parent = node.parent;
        if (
          !ts.isImportClause(parent) &&
          !ts.isNamespaceImport(parent) &&
          !(ts.isPropertyAccessExpression(parent) && parent.expression === node) &&
          !(ts.isElementAccessExpression(parent) && parent.expression === node)
        )
          report(`Unsupported input namespace alias ${normalized}: ${node.text}`);
      }
      if (
        ts.isIdentifier(node) &&
        node.text === "require" &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      )
        report(`Unsupported require alias ${normalized}`);
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      )
        edge(
          node.moduleSpecifier.text,
          ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly,
        );
      if (ts.isCallExpression(node)) {
        const originalCallee = node.expression.getText(ast),
          callee = aliases.get(originalCallee) ?? originalCallee,
          expression = node.getText(ast);
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!))
            edge(node.arguments[0]!.text);
          else {
            const declaration = own?.get(expression);
            if (declaration?.observation)
              report(`Invalid runner observation ${normalized}: ${expression}`);
            if (!declaration) report(`Computed import ${normalized}: ${expression}`);
            else {
              uses.add(expression);
              for (const target of declaration.targets) follow(target);
            }
          }
        } else if (
          (aliases.has(originalCallee) && readOperations.has(callee)) ||
          [...namespaces].some(
            (name) =>
              originalCallee.startsWith(name + ".") &&
              readOperations.has(originalCallee.split(".").at(-1)!),
          ) ||
          /^(?:require|Bun\.(?:file|spawn|spawnSync|build|resolveSync)|import\.meta\.glob)$/.test(
            originalCallee,
          ) ||
          ts.isElementAccessExpression(node.expression) ||
          /\.(?:fulfill|setContent)$/.test(originalCallee)
        ) {
          const matching = inputDeclarations(node);
          if (
            matching.some(
              (declaration) => declaration.observation && !kernelObservation(node, declaration),
            )
          )
            report(`Invalid runner observation ${normalized}: ${expression}`);
          if (!matching.length) report(`Undeclared input ${normalized}: ${expression}`);
          else
            for (const declaration of matching) {
              uses.add(inputKey(declaration));
              for (const target of declaration.targets) follow(target);
            }
        }
      }
      if (
        ts.isNewExpression(node) &&
        /^(?:Worker|SharedWorker|Bun\.Glob)$/.test(node.expression.getText(ast))
      ) {
        const expression = node.getText(ast),
          declaration = own?.get(expression);
        if (declaration?.observation)
          report(`Invalid runner observation ${normalized}: ${expression}`);
        if (!declaration) report(`Undeclared constructed input ${normalized}: ${expression}`);
        else {
          uses.add(expression);
          for (const target of declaration.targets) follow(target);
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(ast);
    for (const [key, declaration] of own ?? [])
      if (!uses.has(key)) report(`Stale declaration ${normalized}: ${declaration.expression}`);
    return found;
  }
  for (const file of entrypoints) visit(file);
  for (const owner of declared.keys())
    if (!files.has(owner)) unresolved.add(`Unused declaration owner: ${owner}`);
  return {
    files: [...files].sort(),
    directories: [...directories].sort(),
    unresolved: [...unresolved].sort(),
  };
}
export function closureSelects(
  changed: readonly string[],
  closure: InputClosure,
  broad: boolean,
): boolean {
  const inputs = new Set(closure.files);
  return (
    changed.some(
      (file) =>
        inputs.has(file) ||
        closure.directories?.some((dir) => dir === "." || file.startsWith(dir + "/")),
    ) ||
    (closure.unresolved.length > 0 && broad)
  );
}

export type BrowserClosures = Record<BrowserCategory, InputClosure>;
const LISTING_FAILURES = [
  "Installed Vitest discovery failed",
  "Unknown browser project selection",
  "Incomplete browser project discovery",
];
/**
 * The installed runner's own file listing as project/file pairs, complete over
 * every project `scripts/visual.mjs` runs. Throws when it cannot be
 * established: category selection then stays broad, and a planner that needs
 * the pairs (scripts/ci-plan.ts, #4163) fails instead of guessing them.
 */
export function listBrowserSpecs(root: string): Spec[] {
  return startBrowserSpecListing(root)();
}
/** The `node --import` hook that writes the listing's exit code (scripts/browser-listing-exit.mjs). */
const LISTING_EXIT_HOOK = pathToFileURL(join(import.meta.dir, "browser-listing-exit.mjs")).href;
/**
 * Starts `listBrowserSpecs`'s listing and returns the wait for it (#5808). The
 * wait returns its specs or throws what `listBrowserSpecs` throws, and a later
 * call repeats that outcome. The planner starts the listing before its unit
 * import graph, which keeps this thread busy for seconds, so the two run side
 * by side. A spawn that fails is thrown by the wait, not here, and the
 * watchdog runs from the start, as `Bun.spawnSync`'s timeout did.
 */
export function startBrowserSpecListing(root: string): () => Spec[] {
  const stem = join(root, "tmp", `browser-selection-${process.pid}-${randomUUID()}`);
  const output = `${stem}.json`,
    status = `${stem}.status`;
  // The timeout stops a hung listing; a loaded run (the determinism gate) scales it.
  const deadline = performance.now() + watchdogMs(15000);
  let child: ReturnType<typeof Bun.spawn> | undefined, failure: { error: unknown } | undefined;
  try {
    mkdirSync(dirname(output), { recursive: true });
    rmSync(output, { force: true });
    // File discovery must not retain the child for unawaited Storybook telemetry retries.
    // Nothing reads its output, so nothing can fill a pipe while the wait runs no event loop.
    child = Bun.spawn(
      [
        "node",
        `--import=${LISTING_EXIT_HOOK}`,
        "../../node_modules/vitest/vitest.mjs",
        "list",
        "--filesOnly",
        `--json=${output}`,
      ],
      {
        cwd: join(root, "packages/ui-kit"),
        env: {
          ...process.env,
          CI: "true",
          STORYBOOK_DISABLE_TELEMETRY: "1",
          BRAIN_LISTING_STATUS: status,
        },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      },
    );
  } catch (error) {
    failure = { error };
  }
  let outcome: { specs: Spec[] } | { error: unknown } | undefined;
  return () => {
    if (!outcome) {
      try {
        if (failure) throw failure.error;
        // Bun reports a child's exit only to an event loop, so its exit code arrives as a file.
        while (!existsSync(status)) {
          if (performance.now() >= deadline) {
            child!.kill();
            throw new Error(LISTING_FAILURES[0]);
          }
          Bun.sleepSync(10);
        }
        if (readFileSync(status, "utf8") !== "0") throw new Error(LISTING_FAILURES[0]);
        const specs = normalizeInventory(JSON.parse(readFileSync(output, "utf8")), root);
        const expected = [
          ...defaultBrowserProjects(root),
          "ui-react-layout",
          "ui-react-endurance",
        ].sort();
        const actual = [...new Set(specs.map((spec) => spec.project))].sort();
        if (
          new Set(expected).size !== expected.length ||
          JSON.stringify(actual) !== JSON.stringify(expected)
        )
          throw new Error(LISTING_FAILURES[2]);
        outcome = { specs };
      } catch (error) {
        outcome = { error };
      } finally {
        rmSync(output, { force: true });
        rmSync(status, { force: true });
      }
    }
    if ("error" in outcome) throw outcome.error;
    return outcome.specs;
  };
}
/** Use the installed runner's actual file discovery; a failure leaves every category broad. */
export function discoverBrowserClosures(
  root: string,
  list: (root: string) => Spec[] = listBrowserSpecs,
  view?: ContentView,
): BrowserClosures {
  const localCache = new Map<string, string | Buffer>();
  const sharedView: ContentView = view ?? {
    content(path: string) {
      let cached = localCache.get(path);
      if (cached === undefined) {
        const bytes = readFileSync(join(root, path));
        cached = bytes.indexOf(0) === -1 ? bytes.toString("utf8") : bytes;
        localCache.set(path, cached);
      }
      return cached;
    },
  };
  const declarations = (file: string): InputDeclaration[] => {
    const full = join(root, file);
    const stat = lstatSync(full);
    if (!(stat.mode & 0o444)) throw new Error(`Unreadable indirect-input declarations: ${file}`);
    const raw = sharedView.content(file);
    const data = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    if (!Array.isArray(data)) throw new Error("Invalid indirect-input declarations");
    return data;
  };
  const cssConfig = [
    "scripts/css-proof-inputs.json",
    "packages/ui-kit/src/styles.css",
    "packages/ui-react/src/styles.css",
  ];
  const cssDeclarations = () => declarations("scripts/css-proof-inputs.json");
  let captures: InputClosure;
  try {
    captures = discoverInputClosure(
      root,
      ["scripts/capture.ts", "scripts/captures", "docs/process/feature-captures.md", ...cssConfig],
      [...declarations("scripts/captures/proof-inputs.json"), ...cssDeclarations()],
      sharedView,
    );
  } catch {
    captures = { files: [], unresolved: ["Cannot establish capture input ownership"] };
  }
  const failed = (message: string): BrowserClosures =>
    Object.fromEntries(
      ["browser", "layout", "endurance", "captures"].map((category) => [
        category,
        category === "captures" ? captures : { files: [], unresolved: [message] },
      ]),
    ) as unknown as BrowserClosures;
  let specs: Spec[];
  try {
    specs = list(root);
  } catch (error) {
    return failed(
      error instanceof Error && LISTING_FAILURES.includes(error.message)
        ? error.message
        : "Installed Vitest discovery unavailable",
    );
  }
  try {
    const visualDeclarations = [
      ...declarations("packages/ui-kit/tests/proof-inputs.json"),
      ...cssDeclarations(),
    ];
    const config = [
      ...cssConfig,
      "packages/ui-kit/tests/proof-inputs.json",
      "packages/ui-kit/vitest.config.ts",
      "packages/ui-kit/vite.config.ts",
      "packages/ui-kit/.storybook/main.ts",
      "packages/ui-kit/.storybook/preview.ts",
    ];
    const entries = (category: BrowserCategory) => [
      ...config,
      ...specs
        .filter((spec) =>
          category === "layout"
            ? spec.project === "ui-react-layout"
            : category === "endurance"
              ? spec.project === "ui-react-endurance"
              : !["ui-react-layout", "ui-react-endurance"].includes(spec.project),
        )
        .map((spec) => spec.file),
    ];
    return {
      browser: discoverInputClosure(root, entries("browser"), visualDeclarations, sharedView),
      layout: discoverInputClosure(root, entries("layout"), visualDeclarations, sharedView),
      endurance: discoverInputClosure(root, entries("endurance"), visualDeclarations, sharedView),
      captures,
    };
  } catch (error) {
    return failed(`Cannot establish indirect input ownership: ${String(error)}`);
  }
}
