/** Independent repository oracle: Bun's resolver + TS's import preprocessor.
 * Production uses its AST walker/TypeScript runtime resolver. No source is executed.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { workspaces } from "../../scripts/ci-plan";
import { discoverTests } from "../../scripts/test-shards";
import { gitResult } from "../../packages/core/tests/git-fixture";

export interface AuditedImport {
  importer: string;
  specifier: string;
  target: string;
  resolved: boolean;
  workspace: string;
  declared: boolean;
  unitOwners: string[];
  runnerOwners: string[];
}

export function auditUnitConsumers(
  root: string,
  browserEntrypoints: readonly string[],
): AuditedImport[] {
  const listed = gitResult(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z");
  if (listed.code) throw new Error(listed.stderr);
  const tracked = new Set(listed.stdout.split("\0").filter(Boolean));
  const paths = [...tracked].filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  const tests = discoverTests(root, ["packages", "tests"]),
    leaves = new Set(tests);
  const packages = workspaces(root),
    packageNames = new Set(packages.map((pkg) => pkg.name)),
    reverse = new Map<string, Set<string>>();
  const records: Omit<AuditedImport, "unitOwners" | "runnerOwners">[] = [];
  const helpers = paths.filter(
    (path) => /^(?:tests\/|packages\/[^/]+\/tests\/)/.test(path) && !leaves.has(path),
  );
  const add = (target: string, owner: string) => {
    const owners = reverse.get(target) ?? new Set<string>();
    owners.add(owner);
    reverse.set(target, owners);
  };
  const helperSet = new Set(helpers);
  const helpersByStem = new Map<string, string[]>();
  for (const helper of helpers) {
    const stem = basename(helper).replace(/\.[cm]?[jt]sx?$/, "");
    const list = helpersByStem.get(stem);
    if (list) list.push(helper);
    else helpersByStem.set(stem, [helper]);
  }
  const existsCache = new Map<string, boolean>();
  const pathExists = (abs: string) => {
    let seen = existsCache.get(abs);
    if (seen === undefined) {
      seen = existsSync(abs);
      existsCache.set(abs, seen);
    }
    return seen;
  };
  for (const file of paths) {
    const text = readFileSync(join(root, file), "utf8");
    const imports = ts.preProcessFile(text, true, true).importedFiles;
    for (const entry of imports) {
      const specifier = entry.fileName;
      const bare = specifier.split("?")[0]!;
      const localOrWorkspace =
        bare.startsWith(".") ||
        bare.startsWith("/") ||
        bare.startsWith("#") ||
        packageNames.has(bare) ||
        (bare.startsWith("@")
          ? packageNames.has(bare.split("/").slice(0, 2).join("/"))
          : packageNames.has(bare.split("/")[0]!));
      let target: string | undefined;
      if (localOrWorkspace) {
        try {
          target = relative(root, Bun.resolveSync(bare, dirname(join(root, file)))).replaceAll(
            "\\",
            "/",
          );
        } catch {
          /* unresolved targets remain a separately tested conservative fallback */
        }
      }
      if (target && tracked.has(target)) add(target, file);
      if (!/^packages\/[^/]+\/tests\//.test(file)) continue;
      const owner = packages.find((pkg) => pkg.dir === file.split("/")[1])!;
      const intended =
        target ??
        (specifier.startsWith(".")
          ? relative(root, resolve(root, dirname(file), specifier))
          : undefined);
      const dependency =
        packages.find((pkg) => specifier === pkg.name || specifier.startsWith(pkg.name + "/")) ??
        packages.find((pkg) => intended?.startsWith(`packages/${pkg.dir}/`));
      if (!dependency || dependency.dir === owner.dir) continue;
      // Missing generated assets and broken relative imports remain explicit
      // inputs. Their runnable owners must pass the same production fallback check.
      if (!intended) throw new Error(`Unresolved audit target: ${file}: ${specifier}`);
      records.push({
        importer: file,
        specifier,
        target: intended,
        resolved: !!target && tracked.has(target),
        workspace: dependency.dir,
        declared: owner.dependencies.includes(dependency.name),
      });
    }
    // Independent lexical file-reference scan, including shell/Python payloads.
    // Remove resolved import spans and comments so source indices or backticked
    // prose in comments cannot collide with unrelated helper stems.
    if (/^(?:tests\/|scripts\/|packages\/[^/]+\/(?:tests|scripts)\/)/.test(file)) {
      const blanks: Array<[number, number]> = imports.map((entry) => [entry.pos, entry.end]);
      if (text.includes("//") || text.includes("/*")) {
        const scanner = ts.createScanner(
          ts.ScriptTarget.Latest,
          false,
          /\.[jt]sx$/i.test(file) ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
          text,
        );
        for (
          let token = scanner.scan();
          token !== ts.SyntaxKind.EndOfFileToken;
          token = scanner.scan()
        ) {
          if (
            token === ts.SyntaxKind.SingleLineCommentTrivia ||
            token === ts.SyntaxKind.MultiLineCommentTrivia
          )
            blanks.push([scanner.getTokenPos(), scanner.getTextPos()]);
        }
      }
      let references: string;
      if (blanks.length === 0) {
        references = text;
      } else {
        blanks.sort((a, b) => a[0] - b[0]);
        const parts: string[] = [];
        let cursor = 0;
        for (const [start, end] of blanks) {
          const from = Math.max(start, cursor);
          if (from > cursor) parts.push(text.slice(cursor, from));
          if (end > from) {
            parts.push(" ".repeat(end - from));
            cursor = end;
          }
        }
        if (cursor < text.length) parts.push(text.slice(cursor));
        references = parts.join("");
      }
      const fileDir = dirname(file);
      const absFileDir = join(root, fileDir);
      for (const match of references.matchAll(
        /["'`]([./\w-]+)["'`]|(?:^|[\s"'`])([./\w-]+\.[cm]?[jt]sx?)(?=$|[\s"'`?])/g,
      )) {
        const value = (match[1] ?? match[2])!;
        const name = basename(value).replace(/\.[cm]?[jt]sx?$/, "");
        const specifier = value.startsWith(".") ? value : `./${value}`;
        // Only helpers can contribute a lexical edge. Impossible relative
        // lookups otherwise fill Bun's native resolver cache with arbitrary
        // quoted words from every test, retaining gigabytes until VM exit.
        // Existing paths include directories and symlink aliases; helper stems
        // include extension-appended/replaced source files and name fallbacks.
        if (!helpersByStem.has(name) && !pathExists(resolve(absFileDir, specifier))) continue;
        let target: string | undefined;
        try {
          target = relative(root, Bun.resolveSync(specifier, absFileDir));
        } catch {
          /* split join arguments / root-relative payload: inspect candidates */
        }
        if (target) {
          if (helperSet.has(target)) add(target, file);
        } else {
          for (const helper of helpersByStem.get(name) ?? []) add(helper, file);
        }
      }
    }
  }
  const owners = (input: string) => {
    const visited = new Set([input]),
      pending = [input];
    for (let i = 0; i < pending.length; i++)
      for (const owner of reverse.get(pending[i]!) ?? [])
        if (!visited.has(owner)) {
          visited.add(owner);
          pending.push(owner);
        }
    return visited;
  };
  const runners = [
    ...browserEntrypoints,
    "packages/ui-kit/vitest.config.ts",
    "scripts/prove-worker-identity.ts",
    "scripts/prove-native-host.ts",
    // Explicit manual/compile entrypoints, not automated unit coverage.
    "packages/ui-backend-pi/scripts/measure-startup.ts",
    "packages/ui-react/tests/render/streaming-bench.tsx",
    "packages/ui-react/tests/block-contract.test-d.ts",
    // Type-only handler-map assertions (#3389), checked by the root `tsc --noEmit`.
    "packages/ui-react/tests/handler-map-frames.test-d.ts",
    "packages/ui-server/tests/maintenance-temp-shared-uid-proof.ts",
  ];
  return records
    .map((record) => {
      const closure = owners(record.importer);
      return {
        ...record,
        unitOwners: tests.filter((file) => closure.has(file)),
        runnerOwners: runners.filter((file) => closure.has(file)),
      };
    })
    .sort((a, b) => `${a.importer}:${a.specifier}`.localeCompare(`${b.importer}:${b.specifier}`));
}
