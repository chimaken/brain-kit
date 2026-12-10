// Workspace-pin probe: verifies what `bun publish` would actually write for
// the `workspace:*` cross-dependencies.
//
// bun resolves workspace pins from the INSTALLED workspace state, so a
// `changeset version` bump without a fresh `bun install` publishes manifests
// pinning the PREVIOUS version — which was never published, making every
// dependent uninstallable (this shipped in 0.2.0). Packing needs no registry
// access and no build: the probe packs each package that has internal deps and
// asserts the pins match the current workspace versions.
//
// Two callers, one implementation so they cannot drift:
//   - scripts/publish.ts refuses the release when the probe fails;
//   - CI's pack job runs it on every PR (`bun scripts/checks/check-publish-pins.ts`),
//     where the smoke test's file: overrides would otherwise mask a wrong pin.

import { mkdtempSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "path";
import { listPublishablePackages } from "../publishable-packages.ts";

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
}

export interface PinFinding {
  package: string;
  dep: string;
  pinned: string | undefined;
  expected: string;
}

const PIN_CONCURRENCY = Math.max(2, Math.min(6, availableParallelism()));

/** Runs `worker` over `items` with bounded concurrency, draining active work on failure. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (firstError === undefined) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]!);
      } catch (error) {
        if (firstError === undefined) firstError = error;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (firstError !== undefined) throw firstError;
  return results;
}

/**
 * Inspects already-packed `<tarballsDir>/<dir>.tgz` archives for every
 * publishable package with internal dependencies and returns every pin that
 * does not match the current workspace version.
 */
export async function checkTarballPins(root: string, tarballsDir: string): Promise<PinFinding[]> {
  const publishable = listPublishablePackages(root);
  const versions = new Map<string, string>(publishable.map((pkg) => [pkg.name, pkg.version]));
  const targets = publishable
    .map((pkg) => {
      const manifest = pkg.manifest as Manifest;
      const internal = Object.keys(manifest.dependencies ?? {}).filter((d) => versions.has(d));
      return { dir: pkg.dir, manifest, internal };
    })
    .filter((entry) => entry.internal.length > 0);

  const perPackage = await mapConcurrent(
    targets,
    PIN_CONCURRENCY,
    async ({ dir, manifest, internal }) => {
      const tarball = join(tarballsDir, `${dir}.tgz`);
      const tar = Bun.spawn(["tar", "-xzOf", tarball, "package/package.json"], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(tar.stdout).text(),
        new Response(tar.stderr).text(),
        tar.exited,
      ]);
      if (exitCode !== 0) {
        throw new Error(
          `Pin probe failed: could not read package/package.json from ${tarball}:\n${stderr}`,
        );
      }
      const packed = JSON.parse(stdout) as { dependencies?: Record<string, string> };
      const findings: PinFinding[] = [];
      for (const dep of internal) {
        const pinned = packed.dependencies?.[dep];
        const expected = versions.get(dep)!;
        if (pinned !== expected) {
          findings.push({ package: manifest.name, dep, pinned, expected });
        }
      }
      return findings;
    },
  );
  return perPackage.flat();
}

/**
 * Packs each package with internal deps into a temporary directory and returns
 * every pin that does not match the current workspace version. Throws when
 * packing itself fails.
 */
export async function checkPublishPins(root: string): Promise<PinFinding[]> {
  const publishable = listPublishablePackages(root);
  const versions = new Map<string, string>(publishable.map((pkg) => [pkg.name, pkg.version]));
  const targets = publishable.filter((pkg) =>
    Object.keys((pkg.manifest as Manifest).dependencies ?? {}).some((d) => versions.has(d)),
  );
  if (targets.length === 0) return [];

  const tarballsDir = mkdtempSync(join(tmpdir(), "brainkit-pin-probe-"));
  try {
    await mapConcurrent(targets, PIN_CONCURRENCY, async (pkg) => {
      const tarball = join(tarballsDir, `${pkg.dir}.tgz`);
      const pack = Bun.spawn([process.execPath, "pm", "pack", "--filename", tarball], {
        cwd: join(root, "packages", pkg.dir),
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const [, stderr, exitCode] = await Promise.all([
        new Response(pack.stdout).text(),
        new Response(pack.stderr).text(),
        pack.exited,
      ]);
      if (exitCode !== 0) {
        throw new Error(`Pin probe failed: could not pack ${pkg.name}:\n${stderr}`);
      }
    });
    return await checkTarballPins(root, tarballsDir);
  } finally {
    rmSync(tarballsDir, { recursive: true, force: true });
  }
}

/** Formats pin mismatches with the operator-facing remediation message. */
export function formatPinFindings(findings: readonly PinFinding[]): string {
  const lines = findings.map(
    (f) =>
      `Publish refused: ${f.package} would ship ${f.dep}@${f.pinned}, ` +
      `but the workspace version is ${f.expected}.`,
  );
  lines.push(
    "bun.lock still records the old workspace versions (a plain — or even " +
      "--force — install does not refresh them): run `rm bun.lock && bun " +
      "install` after versioning, then release again.",
  );
  return lines.join("\n");
}

/** Asserts that already-packed tarballs match the workspace pins, throwing on mismatch. */
export async function assertTarballPublishPins(root: string, tarballsDir: string): Promise<void> {
  const findings = await checkTarballPins(root, tarballsDir);
  if (findings.length === 0) {
    console.log("Workspace pins match the packed manifests.");
    return;
  }
  throw new Error(formatPinFindings(findings));
}

/** Runs the probe and exits the process with the operator-facing message on failure. */
export async function assertPublishPins(root: string): Promise<void> {
  const findings = await checkPublishPins(root);
  if (findings.length === 0) {
    console.log("Workspace pins match the packed manifests.");
    return;
  }
  console.error(formatPinFindings(findings));
  process.exit(1);
}

if (import.meta.main) {
  await assertPublishPins(resolve(process.argv[2] ?? join(import.meta.dir, "../..")));
}
