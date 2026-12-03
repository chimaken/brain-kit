import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("build-execution and typecheck ergonomics (#5157)", () => {
  test("executeBuild succeeds with PATH containing bun and node but no bunx", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brain-build-no-bunx-"));
    tempDirs.push(dir);
    const binDir = join(dir, "bin");
    const root = join(dir, "workspace");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(root, "packages/odysseus/src"), { recursive: true });

    symlinkSync(process.execPath, join(binDir, "bun"));
    const nodePath = Bun.which("node");
    if (nodePath) symlinkSync(nodePath, join(binDir, "node"));
    symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");

    writeFileSync(
      join(root, "packages/odysseus/package.json"),
      JSON.stringify({ name: "@schlessera/brain-odysseus", version: "0.0.1", type: "module" })
    );
    writeFileSync(
      join(root, "packages/odysseus/tsconfig.build.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          outDir: "./dist",
          rootDir: "./src",
          declaration: true,
        },
        include: ["src/**/*.ts"],
      })
    );
    writeFileSync(join(root, "packages/odysseus/src/index.ts"), 'export const island = "Ithaca";\n');

    const runner = join(dir, "run.ts");
    writeFileSync(
      runner,
      `import { executeBuild } from ${JSON.stringify(join(ROOT, "scripts/build-execution.ts"))};
const code = await executeBuild(${JSON.stringify(root)}, [{
  dir: "odysseus",
  name: "@schlessera/brain-odysseus",
  manifest: { name: "@schlessera/brain-odysseus", version: "0.0.1" },
}], 1);
process.exit(code);
`
    );

    const proc = Bun.spawn([join(binDir, "bun"), runner], {
      cwd: root,
      env: { PATH: binDir, HOME: dir, TMPDIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, `BUILD_WITHOUT_BUNX_FAILED: ${stdout}\n${stderr}`).toBe(0);
    expect(existsSync(join(root, "packages/odysseus/dist/index.js")), "DIST_EMITTED").toBe(true);
  });

  test("root package.json typecheck sets the 6 GB Node heap limit", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.typecheck, "TYPECHECK_SCRIPT_HAS_6GB_HEAP").toContain("--max-old-space-size=6144");
  });
});
