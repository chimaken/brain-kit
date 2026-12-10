/**
 * How the planner's walkers parse and resolve (#5808): unit import consumers
 * (`discoverUnitImports`, scripts/unit-test-consumers.ts) and browser input
 * closures (`discoverInputClosure`, scripts/browser-input-closure.ts). Both
 * parse with the same arguments and resolve with the same options, and one
 * plan resolves each import once.
 *
 * Resolutions live on the tree view, which `planChecks` creates for one plan
 * and then drops. A later plan, or a test that edits a fixture between plans,
 * never reads an earlier plan's resolution. A walker given no view keeps
 * nothing. Parsed trees are not kept: keeping one plan's trees raised its
 * resident memory from about 0.5 GB to 2.3 GB to save about a second.
 */
import ts from "typescript";
import { resolveRuntimeModule } from "../runtime-module-resolution";

/** The module resolution both walkers use: TypeScript's bundler mode under Bun's export condition. */
export const PLAN_RESOLUTION_OPTIONS: ts.CompilerOptions = {
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  module: ts.ModuleKind.ESNext,
  customConditions: ["bun"],
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
  jsx: ts.JsxEmit.ReactJSX,
};

/**
 * The walkers read the syntax tree through `ts.forEachChild`, `getText` and
 * parse diagnostics, none of which include JSDoc, so JSDoc is not parsed.
 * Over every tracked source file the trees and diagnostics are identical, and
 * parsing takes about an eighth less time.
 */
const PARSE_OPTIONS: ts.CreateSourceFileOptions = {
  languageVersion: ts.ScriptTarget.Latest,
  jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
};

/** The parse both walkers make of `file`, with parent pointers. */
export function parseSource(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, PARSE_OPTIONS, true);
}

interface PlanResolutions {
  resolved: Map<string, ts.ResolvedModuleFull | undefined>;
  /** TypeScript's own per-directory resolution cache, as `tsc` keeps for one program. */
  modules: ts.ModuleResolutionCache;
}
const plans = new WeakMap<object, PlanResolutions>();

function planResolutions(view: object | undefined): PlanResolutions | undefined {
  if (!view) return undefined;
  let resolutions = plans.get(view);
  if (!resolutions)
    plans.set(
      view,
      (resolutions = {
        resolved: new Map(),
        modules: ts.createModuleResolutionCache(
          ts.sys.getCurrentDirectory(),
          ts.sys.useCaseSensitiveFileNames ? (name) => name : (name) => name.toLowerCase(),
          PLAN_RESOLUTION_OPTIONS,
        ),
      }),
    );
  return resolutions;
}

function resolution(
  view: object | undefined,
  key: string,
  resolve: (cache: ts.ModuleResolutionCache | undefined) => ts.ResolvedModuleFull | undefined,
): ts.ResolvedModuleFull | undefined {
  const resolutions = planResolutions(view);
  if (resolutions?.resolved.has(key)) return resolutions.resolved.get(key);
  const resolved = resolve(resolutions?.modules);
  resolutions?.resolved.set(key, resolved);
  return resolved;
}

/** What `specifier` executes as from `containingFile` (`resolveRuntimeModule`), once per view. */
export function resolveRuntime(
  view: object | undefined,
  specifier: string,
  containingFile: string,
): ts.ResolvedModuleFull | undefined {
  return resolution(view, `runtime\0${containingFile}\0${specifier}`, (cache) =>
    resolveRuntimeModule(specifier, containingFile, PLAN_RESOLUTION_OPTIONS, cache),
  );
}

/** What a type-only import of `specifier` from `containingFile` reads, once per view. */
export function resolveTypeOnly(
  view: object | undefined,
  specifier: string,
  containingFile: string,
): ts.ResolvedModuleFull | undefined {
  return resolution(
    view,
    `type\0${containingFile}\0${specifier}`,
    (cache) =>
      ts.resolveModuleName(specifier, containingFile, PLAN_RESOLUTION_OPTIONS, ts.sys, cache)
        .resolvedModule,
  );
}
