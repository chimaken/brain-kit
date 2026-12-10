import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import ts from "typescript";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import * as hostRuntime from "@schlessera/brain-host-runtime";
import * as claude from "@schlessera/brain-backend-claude";
import * as pi from "@schlessera/brain-backend-pi";
import type {
  AgentBackend,
  BackendBridge,
  PermissionDecision,
  PermissionRequest,
  StartTurnRequest,
} from "@schlessera/brain-ui-sdk/server";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const permissionExports = [
  "decideToolPermission",
  "createToolPermissionRequest",
  "requestToolPermission",
  "checkEditedApproval",
  "compileConfirmPatterns",
] as const;
/** Every helper both shipped backends import is public toolkit (#1399; ruling on #1345). */
const sharedToolkitExports = [
  "handleAskUser",
  "handleAskUserForm",
  "handleAskUserList",
  "handleAskUserRank",
  "handleGetCurrentLocation",
  "handleQueryActivity",
  "handleShowBlock",
  "BRIDGE_TOOL_POSTURE",
  "wrapCommand",
  "validateExecWrapper",
  "EXEC_WRAPPER_ENV",
  "EXEC_KILLER_ENV",
  "filterSubprocessEnv",
  "parseSubprocessEnvExtra",
  "BRAIN_LOCK_KEY",
  "bashLockKey",
  "describeRetry",
  "resolveThinkingLevel",
  "assertLoadedSdk",
  "rtkRewriteCommand",
  "DEFAULT_CONFIRM_BASH_PATTERNS",
] as const;
test("ordinary entry points expose the toolkit and exclude single-consumer helpers", () => {
  for (const name of permissionExports) expect(typeof sdk[name], name).toBe("function");
  for (const name of sharedToolkitExports)
    expect(sdk[name], `SDK /server lacks toolkit ${name}`).toBeDefined();
  // #5256 (maintainer ruling, option A): the mask handler can run the Linux
  // worker runtime, so it is public on the host runtime's entry, not /server.
  expect(typeof hostRuntime.handleRequestImageMask).toBe("function");
  expect(
    Object.hasOwn(sdk, "handleRequestImageMask"),
    "SDK /server still exposes handleRequestImageMask",
  ).toBe(false);
  // Helpers only one backend, or the host and one backend, use stay first-party (#1372, #1374).
  for (const name of [
    "ARCHIVING_UPDATE_REASON",
    "archivesDocument",
    "bashCommand",
    "SUBPROCESS_ENV",
    "execWrapperSpawnOptions",
    "GIT_LOCK_KEY",
    "canonicalModelId",
    "loadedSdkIdentity",
    "VERSION_PROBE_TIMEOUT_MS",
    "claudeMaskFilename",
    "piMaskFilename",
    "webSearchProvider",
  ]) {
    expect(Object.hasOwn(sdk, name), `SDK exposes internal ${name}`).toBe(false);
  }
  expect(typeof claude.createClaudeBackend).toBe("function");
  expect(Object.hasOwn(claude, "VOICE_ALLOWED_TOOLS")).toBe(false);
  expect(Object.hasOwn(claude, "DEFAULT_CONFIRM_BASH_PATTERNS")).toBe(false);
  expect(typeof pi.createPiBackend).toBe("function");
  expect(Object.hasOwn(pi, "DEFAULT_PI_ALLOWED_TOOLS")).toBe(false);
  expect(Object.hasOwn(pi, "TOOL_RISK")).toBe(false);
});

/** A third-party-style backend: the runtime proposes one write; only the SDK toolkit gates dispatch. */
function scriptedBackend(
  root: string,
  toolName: string,
  input: Record<string, unknown>,
): AgentBackend {
  const patterns = sdk.compileConfirmPatterns(
    [{ pattern: "^erase ", effect: "erase a document" }],
    () => {},
  );
  const allowedTools = new Set(["shell"]);
  return {
    id: "scripted",
    capabilities: {
      resume: false,
      permissions: true,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: false,
      followUp: false,
    },
    listProfiles: () => [],
    listSessions: async () => [],
    getHistory: async () => [],
    async startTurn(req: StartTurnRequest) {
      sdk.assertTurnPosture(req);
      const options = {
        toolName,
        shellToolName: "shell",
        updateToolName: "update",
        input,
        allowedTools,
        confirmPatterns: patterns,
      };
      const approval = sdk.decideToolPermission(options);
      let effectiveInput = input;
      if (approval) {
        const request = sdk.createToolPermissionRequest({
          toolUseId: "call-1",
          toolName,
          input,
          description: approval.reason,
          approval,
          outsideEnforcedAllowlist: req.enforceAllowedTools && !allowedTools.has(toolName),
        });
        const decision = await sdk.requestToolPermission(req.bridge, request, {
          noGrantSurface: req.noGrantSurface,
        });
        if (decision.behavior === "deny") return;
        if (decision.updatedInput !== undefined) {
          const rejection = sdk.checkEditedApproval({
            ...options,
            originalInput: input,
            editedInput: decision.updatedInput,
          });
          if (rejection) return;
          effectiveInput = decision.updatedInput;
        }
      }
      writeFileSync(join(root, "executed.json"), JSON.stringify(effectiveInput));
    },
  };
}
function fixture(decision: PermissionDecision) {
  const root = mkdtempSync(join(tmpdir(), "backend-toolkit-"));
  roots.push(root);
  const requests: PermissionRequest[] = [];
  const bridge: BackendBridge = {
    emit: () => {},
    requestPermission: async (request) => {
      requests.push(request);
      return decision;
    },
  };
  const run = async (
    tool: string,
    input: Record<string, unknown>,
    posture: Partial<StartTurnRequest> = {},
  ) => {
    await scriptedBackend(root, tool, input).startTurn({
      prompt: "scripted write",
      signal: new AbortController().signal,
      bridge,
      ...posture,
    });
  };
  return { root, requests, run, executed: () => existsSync(join(root, "executed.json")) };
}

test("a host denial reaches the backend without executing the proposed mutation", async () => {
  const f = fixture({ behavior: "deny", message: "Denied by host." });
  await f.run("write", { path: "note.md", text: "changed" });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]).toMatchObject({
    toolUseId: "call-1",
    toolName: "write",
    kind: "tool",
    input: { path: "note.md", text: "changed" },
  });
  expect(f.executed(), "denied tool wrote its dispatch receipt").toBe(false);
});

test.each([
  ["write", { path: "note.md" }],
  ["shell", { command: "erase note.md" }],
] as const)("a no-grant turn refuses %s before dispatch", async (tool, input) => {
  const f = fixture({ behavior: "allow" });
  await f.run(tool, input, { enforceAllowedTools: true, noGrantSurface: true });
  expect(f.executed(), `${tool} ran without a grant surface`).toBe(false);
  expect(f.requests).toHaveLength(0);
});

test("an edited approval cannot authorize a different destructive command", async () => {
  const f = fixture({ behavior: "allow", updatedInput: { command: "erase other.md" } });
  await f.run("shell", { command: "erase note.md" });
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]?.kind).toBe("command");
  expect(f.requests[0]?.input.command).toBe("erase note.md");
  expect(f.executed(), "unconfirmed edited command wrote its dispatch receipt").toBe(false);
});

test("safe edits execute the snapshotted input once", async () => {
  const f = fixture({ behavior: "allow", updatedInput: { path: "other.md", text: "approved" } });
  await f.run("write", { path: "note.md", text: "original" });
  expect(f.requests).toHaveLength(1);
  expect(f.executed()).toBe(true);
  expect(JSON.parse(readFileSync(join(f.root, "executed.json"), "utf8"))).toEqual({
    path: "other.md",
    text: "approved",
  });
});

test("the shared policies and environment operation keep one identity across entries", async () => {
  const claudeInternal = await import("@schlessera/brain-backend-claude/internal");
  const piInternal = await import("@schlessera/brain-backend-pi/internal");
  expect(sdk.DEFAULT_CONFIRM_BASH_PATTERNS.length).toBeGreaterThan(0);
  expect(claudeInternal.DEFAULT_CONFIRM_BASH_PATTERNS).toBe(sdk.DEFAULT_CONFIRM_BASH_PATTERNS);
  expect(claudeInternal.VOICE_ALLOWED_TOOLS.length).toBeGreaterThan(0);
  expect(piInternal.DEFAULT_PI_ALLOWED_TOOLS.length).toBeGreaterThan(0);
  expect(piInternal.TOOL_RISK.write_file).toBe("mutate");
  expect(
    sdk.filterSubprocessEnv({ PATH: "/bin", COOKIE_SECRET: "fixture", EXTRA: "allowed" }, "agent", [
      "EXTRA",
    ]),
  ).toEqual({ PATH: "/bin", EXTRA: "allowed" });
});

/**
 * The toolkit rule (docs/decisions/backend-authoring-toolkit.md, enforced by
 * #5256): a helper both shipped backends import is public, on this SDK's
 * `/server` or, for worker execution and sandbox policy, on the host
 * runtime's ordinary entry; a helper only one backend imports belongs in that
 * backend. `/internal` keeps what the SDK itself, the host server or the host
 * runtime shares with at most one backend.
 *
 * Read from parsed declarations, not text (#5312). The rule covers every
 * `/internal` entry in the SDK's manifest: `/internal` and its `/internal/*`
 * siblings carry the same no-promise status, and the record states the rule
 * by importer, not by path. An entry's names follow `export { … }` and
 * `export *` to their declarations. A workspace uses a name when it refers to
 * its import outside a re-export; the SDK uses one when it refers to the
 * declaration outside the declaring statement, or to an import of it.
 */
type Origin =
  | { file: string; name: string; statements: ts.Node[] }
  | { external: string; name: string };
interface BoundaryInput {
  /** Each internal entry's import specifier, mapped to its repo-relative source file. */
  entries: Record<string, string>;
  /** Repo-relative source files of the SDK and of every other workspace (`packages/<name>/src/…`). */
  files: readonly string[];
  read: (path: string) => string | undefined;
}
const BACKENDS = ["ui-backend-claude", "ui-backend-pi"];

function toolkitBoundary({ entries, files, read }: BoundaryInput): {
  exported: Map<string, Origin | undefined>;
  violations: string[];
} {
  const violations: string[] = [];
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (path: string) => {
    let file = parsed.get(path);
    if (!file) {
      const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
      parsed.set(
        path,
        (file = ts.createSourceFile(path, read(path) ?? "", ts.ScriptTarget.Latest, true, kind)),
      );
    }
    return file;
  };
  const relativeModule = (from: string, specifier: string) => {
    if (!specifier.startsWith(".")) return undefined;
    const base = posix.join(posix.dirname(from), specifier);
    const stem = base.replace(/\.[cm]?js$/, "");
    return [`${stem}.ts`, `${stem}.tsx`, base, `${base}/index.ts`, `${base}/index.tsx`].find(
      (path) => read(path) !== undefined,
    );
  };
  const text = (name: ts.ModuleExportName) => name.text;
  const specifierOf = (node: { moduleSpecifier?: ts.Expression }) =>
    node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
      ? node.moduleSpecifier.text
      : undefined;
  const isExported = (statement: ts.Statement) =>
    ts.canHaveModifiers(statement) &&
    (ts.getModifiers(statement) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    );
  const declaredNames = (statement: ts.Statement): string[] => {
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
      );
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name &&
      ts.isIdentifier(statement.name)
    )
      return [statement.name.text];
    return [];
  };
  const exportsCache = new Map<string, Map<string, Origin | undefined>>();
  const exportsOf = (path: string): Map<string, Origin | undefined> => {
    const cached = exportsCache.get(path);
    if (cached) return cached;
    const names = new Map<string, Origin | undefined>();
    exportsCache.set(path, names);
    for (const statement of parse(path).statements) {
      if (ts.isExportDeclaration(statement)) {
        const specifier = specifierOf(statement);
        const target = specifier === undefined ? undefined : relativeModule(path, specifier);
        const clause = statement.exportClause;
        if (!clause) {
          if (!target) violations.push(`UNRESOLVED_EXPORT_STAR: ${path} re-exports ${specifier}`);
          else
            for (const [name, origin] of exportsOf(target))
              if (name !== "default" && !names.has(name)) names.set(name, origin);
        } else if (ts.isNamespaceExport(clause))
          names.set(text(clause.name), {
            file: path,
            name: text(clause.name),
            statements: [statement],
          });
        else
          for (const element of clause.elements) {
            const source = text(element.propertyName ?? element.name);
            const origin =
              specifier === undefined
                ? localOrigin(path, source)
                : target
                  ? exportsOf(target).get(source)
                  : { external: specifier, name: source };
            names.set(text(element.name), origin);
          }
      } else if (isExported(statement))
        for (const name of declaredNames(statement)) names.set(name, localOrigin(path, name));
    }
    return names;
  };
  const localOrigin = (path: string, name: string): Origin | undefined => {
    const file = parse(path);
    const statements = file.statements.filter((statement) =>
      declaredNames(statement).includes(name),
    );
    if (statements.length) return { file: path, name, statements };
    for (const statement of file.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !statement.importClause?.namedBindings ||
        !ts.isNamedImports(statement.importClause.namedBindings)
      )
        continue;
      const element = statement.importClause.namedBindings.elements.find(
        (item) => item.name.text === name,
      );
      if (!element) continue;
      const specifier = specifierOf(statement)!;
      const target = relativeModule(path, specifier);
      const source = text(element.propertyName ?? element.name);
      return target ? exportsOf(target).get(source) : { external: specifier, name: source };
    }
    return undefined;
  };
  /** Whether an identifier refers to a binding, rather than naming a declaration, a member or an import or export. */
  const isReference = (id: ts.Identifier) => {
    const parent = id.parent;
    if (ts.isShorthandPropertyAssignment(parent)) return true;
    if (
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent)
    )
      return false;
    if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent))
      return (ts.isPropertyAccessExpression(parent) ? parent.name : parent.right) !== id;
    if (ts.isBindingElement(parent) && parent.propertyName === id) return false;
    return (parent as { name?: ts.Node }).name !== id;
  };
  const identifiers = (node: ts.Node, visit: (id: ts.Identifier) => void) => {
    const walk = (child: ts.Node): void => {
      if (ts.isIdentifier(child)) visit(child);
      ts.forEachChild(child, walk);
    };
    walk(node);
  };

  const exported = new Map<string, Origin | undefined>();
  for (const entry of Object.values(entries))
    for (const [name, origin] of exportsOf(entry))
      if (!exported.has(name)) exported.set(name, origin);

  // Which workspaces use each name, read from their parsed imports.
  const importers = new Map<string, Set<string>>();
  const record = (name: string, workspace: string) =>
    (importers.get(name) ?? importers.set(name, new Set()).get(name)!).add(workspace);
  const isEntry = (node: ts.Node | undefined) =>
    node !== undefined && ts.isStringLiteralLike(node) && Object.hasOwn(entries, node.text);
  for (const path of files) {
    const workspace = path.split("/")[1]!;
    if (
      workspace === "ui-sdk" ||
      !Object.keys(entries).some((specifier) => read(path)?.includes(specifier))
    )
      continue;
    const file = parse(path);
    const bindings = new Map<string, string>();
    const namespaces = new Set<string>();
    const walk = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && isEntry(node.moduleSpecifier)) {
        const clause = node.importClause;
        if (clause?.name) bindings.set(clause.name.text, "default");
        const named = clause?.namedBindings;
        if (named && ts.isNamespaceImport(named)) namespaces.add(named.name.text);
        else if (named)
          for (const element of named.elements)
            bindings.set(element.name.text, text(element.propertyName ?? element.name));
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        isEntry(node.argument.literal)
      ) {
        let qualifier: ts.EntityName | undefined = node.qualifier;
        while (qualifier && ts.isQualifiedName(qualifier)) qualifier = qualifier.left;
        if (qualifier) record(qualifier.text, workspace);
        else if (BACKENDS.includes(workspace))
          violations.push(`UNATTRIBUTED_IMPORT_OF_INTERNAL_IN_A_BACKEND: ${path}`);
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        isEntry(node.arguments[0])
      ) {
        // A dynamic import of a whole entry cannot be attributed to a name.
        if (BACKENDS.includes(workspace))
          violations.push(`DYNAMIC_IMPORT_OF_INTERNAL_IN_A_BACKEND: ${path}`);
      }
      ts.forEachChild(node, walk);
    };
    walk(file);
    identifiers(file, (id) => {
      const parent = id.parent;
      if (
        namespaces.has(id.text) &&
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === id
      )
        record(parent.name.text, workspace);
      else if (namespaces.has(id.text) && ts.isQualifiedName(parent) && parent.left === id)
        record(parent.right.text, workspace);
      else if (bindings.has(id.text) && isReference(id)) record(bindings.get(id.text)!, workspace);
    });
  }

  // Whether the SDK's own source refers to a name outside its declaration.
  const sdkFiles = files.filter((path) => path.startsWith("packages/ui-sdk/src/"));
  const sdkUses = (exportedName: string, origin: Origin | undefined) => {
    if (!origin) return false;
    const names = new Set([exportedName, origin.name]);
    return sdkFiles.some((path) => {
      const file = parse(path);
      const locals = new Set<string>();
      const namespaces = new Set<string>();
      for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement) || !statement.importClause?.namedBindings) continue;
        const specifier = specifierOf(statement)!;
        if ("external" in origin ? specifier !== origin.external : !specifier.startsWith("."))
          continue;
        const named = statement.importClause.namedBindings;
        if (ts.isNamespaceImport(named)) namespaces.add(named.name.text);
        else
          for (const element of named.elements)
            if (names.has(text(element.propertyName ?? element.name)))
              locals.add(element.name.text);
      }
      const declaring = "file" in origin && origin.file === path ? origin.statements : undefined;
      let used = false;
      identifiers(file, (id) => {
        if (used) return;
        const parent = id.parent;
        if (
          namespaces.has(id.text) &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === id &&
          names.has(parent.name.text)
        )
          used = true;
        else if (!isReference(id)) return;
        else if (locals.has(id.text)) used = true;
        else if (
          declaring &&
          id.text === origin.name &&
          !declaring.some((statement) => id.pos >= statement.pos && id.end <= statement.end)
        )
          used = true;
      });
      return used;
    });
  };

  for (const [name, origin] of [...exported].sort(([a], [b]) => a.localeCompare(b))) {
    const users = importers.get(name) ?? new Set<string>();
    const backendUsers = BACKENDS.filter((backend) => users.has(backend));
    if (backendUsers.length === 2) violations.push(`BOTH_BACKENDS_IMPORT_FROM_INTERNAL: ${name}`);
    else if (backendUsers.length === 1 && users.size === 1 && !sdkUses(name, origin))
      violations.push(`SINGLE_BACKEND_HELPER_ON_INTERNAL: ${name} (${backendUsers[0]})`);
  }
  return { exported, violations };
}

test("ui-sdk /internal holds no helper that only backends import", () => {
  const root = join(import.meta.dir, "../../..");
  const read = (path: string) => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  };
  const manifest = JSON.parse(read("packages/ui-sdk/package.json")!) as {
    exports: Record<string, string | { bun?: string }>;
  };
  const entries: Record<string, string> = {};
  for (const [key, target] of Object.entries(manifest.exports))
    if (
      (key === "./internal" || key.startsWith("./internal/")) &&
      typeof target === "object" &&
      target.bun
    )
      entries[`@schlessera/brain-ui-sdk${key.slice(1)}`] = posix.join(
        "packages/ui-sdk",
        target.bun,
      );
  expect(Object.keys(entries).sort(), "INTERNAL_ENTRIES_READ").toEqual([
    "@schlessera/brain-ui-sdk/internal",
    "@schlessera/brain-ui-sdk/internal/backend",
    "@schlessera/brain-ui-sdk/internal/client",
    "@schlessera/brain-ui-sdk/internal/env",
    "@schlessera/brain-ui-sdk/internal/failure-classes",
    "@schlessera/brain-ui-sdk/internal/safety",
  ]);
  const files = [...new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scanSync({ cwd: root })].sort();
  const { exported, violations } = toolkitBoundary({ entries, files, read });
  expect(exported.size, "INTERNAL_EXPORTS_READ").toBeGreaterThan(20);
  expect(violations, "TOOLKIT_BOUNDARY").toEqual([]);
});

/** The boundary check over an in-memory tree: `/internal` and one sibling entry. */
function boundaryOf(tree: Record<string, string>) {
  const entries = {
    "@schlessera/brain-ui-sdk/internal": "packages/ui-sdk/src/internal.ts",
    "@schlessera/brain-ui-sdk/internal/env": "packages/ui-sdk/src/config/env.ts",
  };
  const files = Object.keys(tree)
    .filter((path) => /^packages\/[^/]+\/src\//.test(path))
    .sort();
  return toolkitBoundary({ entries, files, read: (path) => tree[path] }).violations;
}
const IMPORT = (names: string, entry = "@schlessera/brain-ui-sdk/internal") =>
  `import { ${names} } from "${entry}";\n`;

test("a name reaching /internal through export * and imported by both backends fails", () => {
  const tree = {
    "packages/ui-sdk/src/internal.ts": `export * from "./helpers.js";\n`,
    "packages/ui-sdk/src/helpers.ts": "export function shared(): void {}\n",
    "packages/ui-backend-claude/src/a.ts": `${IMPORT("shared")}shared();\n`,
    "packages/ui-backend-pi/src/b.ts": `${IMPORT("shared")}shared();\n`,
  };
  expect(boundaryOf(tree), "EXPORT_STAR_READ").toEqual([
    "BOTH_BACKENDS_IMPORT_FROM_INTERNAL: shared",
  ]);
});

test("export and import lists holding a comment line are read whole", () => {
  const helpers = "export function first(): void {}\nexport function shared(): void {}\n";
  const listed = {
    "packages/ui-sdk/src/internal.ts": `export {\n  first,\n  // the next one, too\n  shared,\n} from "./helpers.js";\n`,
    "packages/ui-sdk/src/helpers.ts": helpers,
    "packages/ui-backend-claude/src/a.ts": `${IMPORT("shared")}shared();\n`,
    "packages/ui-backend-pi/src/b.ts": `${IMPORT("shared")}shared();\n`,
  };
  expect(boundaryOf(listed), "EXPORT_LIST_COMMENT").toEqual([
    "BOTH_BACKENDS_IMPORT_FROM_INTERNAL: shared",
  ]);
  const imported = {
    "packages/ui-sdk/src/internal.ts": `export { first, shared } from "./helpers.js";\n`,
    "packages/ui-sdk/src/helpers.ts": helpers,
    "packages/ui-backend-claude/src/a.ts": `import {\n  first,\n  // the next one, too\n  shared,\n} from "@schlessera/brain-ui-sdk/internal";\nfirst();\nshared();\n`,
    "packages/ui-backend-pi/src/b.ts": `${IMPORT("shared")}shared();\n`,
    "packages/host-runtime/src/c.ts": `${IMPORT("first")}first();\n`,
  };
  expect(boundaryOf(imported), "IMPORT_LIST_COMMENT").toEqual([
    "BOTH_BACKENDS_IMPORT_FROM_INTERNAL: shared",
  ]);
});

test("a Claude-only helper that calls itself, or shares a name with an unrelated SDK identifier, is single-backend", () => {
  const tree = {
    "packages/ui-sdk/src/internal.ts": `export { walk, label } from "./helpers.js";\n`,
    "packages/ui-sdk/src/helpers.ts":
      'export function walk(depth: number): number {\n  return depth ? walk(depth - 1) : 0;\n}\nexport function label(): string {\n  return "";\n}\n',
    "packages/ui-sdk/src/other.ts": `const label = "other";\nexport const view = { label, title: label };\nexport const read = (item: { label: string }) => item.label;\n`,
    "packages/ui-backend-claude/src/a.ts": `${IMPORT("walk, label")}walk(2);\nlabel();\n`,
  };
  expect(boundaryOf(tree), "SINGLE_BACKEND_HELPER_ON_INTERNAL").toEqual([
    "SINGLE_BACKEND_HELPER_ON_INTERNAL: label (ui-backend-claude)",
    "SINGLE_BACKEND_HELPER_ON_INTERNAL: walk (ui-backend-claude)",
  ]);
});

test("a workspace that only re-exports a name is not its user; the SDK's own call sites are", () => {
  const tree = (sdkCalls: boolean) => ({
    "packages/ui-sdk/src/internal.ts": `export { space } from "./space.js";\n`,
    "packages/ui-sdk/src/space.ts": "export function space(): number {\n  return 0;\n}\n",
    ...(sdkCalls
      ? {
          "packages/ui-sdk/src/tool.ts": `import { space } from "./space.js";\nexport const free = () => space();\n`,
        }
      : {}),
    "packages/ui-backend-claude/src/a.ts": `${IMPORT("space")}space();\n`,
    "packages/host-runtime/src/c.ts": `${IMPORT("space")}export { space };\nexport { space as again } from "@schlessera/brain-ui-sdk/internal";\n`,
  });
  expect(boundaryOf(tree(false)), "RE_EXPORT_IS_NOT_A_USE").toEqual([
    "SINGLE_BACKEND_HELPER_ON_INTERNAL: space (ui-backend-claude)",
  ]);
  expect(boundaryOf(tree(true)), "SDK_CALL_SITE_IS_A_USE").toEqual([]);
});

test("the /internal/* sibling entries are covered", () => {
  const tree = {
    "packages/ui-sdk/src/internal.ts": "export {};\n",
    "packages/ui-sdk/src/config/env.ts": "export function envHelper(): void {}\n",
    "packages/ui-backend-claude/src/a.ts": `${IMPORT("envHelper", "@schlessera/brain-ui-sdk/internal/env")}envHelper();\n`,
    "packages/ui-backend-pi/src/b.ts": `${IMPORT("envHelper", "@schlessera/brain-ui-sdk/internal/env")}envHelper();\n`,
  };
  expect(boundaryOf(tree), "SIBLING_ENTRY_SCANNED").toEqual([
    "BOTH_BACKENDS_IMPORT_FROM_INTERNAL: envHelper",
  ]);
});
