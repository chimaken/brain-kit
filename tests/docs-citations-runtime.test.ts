import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { ROOT } from "../scripts/checks/check-citations.ts";

function runChecker(directory: string) {
  return Bun.spawnSync([process.execPath, "scripts/checks/check-citations.ts"], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  });
}

function fixture(
  run: (directory: string, source: string, command: () => ReturnType<typeof runChecker>) => void,
  exceptions: Record<string, string> = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "docs-citation-proof-"));
  try {
    mkdirSync(join(directory, "scripts", "lib"), { recursive: true });
    mkdirSync(join(directory, "scripts", "checks"), { recursive: true });
    mkdirSync(join(directory, "docs", "decisions"), { recursive: true });
    mkdirSync(join(directory, "src"));
    writeFileSync(
      join(directory, "scripts", "lib", "git.ts"),
      readFileSync(join(ROOT, "scripts/lib/git.ts"), "utf8"),
    );
    const checker = readFileSync(join(ROOT, "scripts/checks/check-citations.ts"), "utf8");
    const parsed = ts.createSourceFile("check-citations.ts", checker, ts.ScriptTarget.Latest, true);
    const declaration = parsed.statements
      .flatMap((statement) =>
        ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [],
      )
      .find((node) => ts.isIdentifier(node.name) && node.name.text === "CITATION_EXCEPTIONS");
    expect(declaration?.initializer && ts.isObjectLiteralExpression(declaration.initializer)).toBe(
      true,
    );
    const ledger = declaration!.initializer!;
    // Copy executable code unchanged, replacing only the real repository's
    // static exception data with this tiny repository's explicit fixtures.
    writeFileSync(
      join(directory, "scripts/checks/check-citations.ts"),
      checker.slice(0, ledger.getStart(parsed)) +
        JSON.stringify(exceptions) +
        checker.slice(ledger.getEnd()),
    );
    const init = Bun.spawnSync(["git", "init", "-q"], { cwd: directory });
    expect(init.exitCode).toBe(0);
    const source = "src/hooks.ts";
    writeFileSync(
      join(directory, source),
      "// fixture source\nexport const citationProof = true;\n",
    );
    const command = () => runChecker(directory);
    run(directory, source, command);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the command discovers nested guides, plans and investigations outside decisions", () => {
  fixture((directory, source, command) => {
    const before = command();
    const count = (output: string) => Number(output.match(/(\d+) citation\(s\):/)?.[1]);
    const baseline = count(before.stdout.toString());
    expect(Number.isFinite(baseline)).toBe(true);
    for (const subject of ["guides", "plans", "investigations"]) {
      const folder = join(directory, "docs", subject);
      mkdirSync(folder);
      const file = join(folder, "README.md");
      writeFileSync(file, "(`citationProof`, `" + source + "`)\n");
    }
    const result = command();
    // Exactly three independently supplied citations must be discovered.
    expect(count(result.stdout.toString()) - baseline).toBe(3);
    expect(before.exitCode).toBe(0);
    expect(result.exitCode).toBe(0);
  });
});

test("the command exits unsuccessfully for a missing anchor or a line citation in a non-decision document", () => {
  fixture((directory, source, command) => {
    const file = join(directory, "docs", "guide.md");
    writeFileSync(file, "(`retiredProof`, `" + source + "`)\n");
    const missing = command();
    expect(missing.stdout.toString()).toContain(`${relative(directory, file)}:1`);
    expect(missing.stdout.toString()).toContain(
      "names `retiredProof`, which src/hooks.ts no longer contains",
    );
    expect(missing.exitCode).toBe(1);
    writeFileSync(file, "(`citationProof`, `" + source + ":2`)\n");
    const line = command();
    expect(line.stdout.toString()).toContain("cite the symbol instead");
    expect(line.exitCode).toBe(1);
  });
});

test("the command exits unsuccessfully for a stale exception", () => {
  fixture(
    (_directory, _source, command) => {
      const result = command();
      expect(result.stdout.toString()).toContain(
        "exception docs/guide.md|src/hooks.ts:2 declares 1 citation(s), matches 0",
      );
      expect(result.exitCode).toBe(1);
    },
    { "docs/guide.md|src/hooks.ts:2": "historical fixture that is no longer cited" },
  );
});
