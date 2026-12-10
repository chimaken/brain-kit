import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { balanceBrowserSpecs, readBrowserCosts, UNKNOWN_BROWSER_SECONDS } from "./browser-shards";
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function specIdentity(file: TestSpecification) {
  const project = file.project.name.replace(/ \((?:chromium|webkit)\)$/, "");
  return {
    project,
    key: `${project}::${relative(ROOT, file.moduleId).replaceAll("\\", "/")}`,
    file,
  };
}

/**
 * Balances --shard runs using reviewed browser costs, and sorts specs
 * heaviest-project-first and heaviest-file-first so long specs never sit at
 * the tail of a shard. Unsharded discovery still returns every file unchanged.
 */
export class MeasuredBrowserSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    const specs = files.map(specIdentity);
    const costs = readBrowserCosts();
    const partitions = balanceBrowserSpecs(specs, shard.count, costs);
    if (shard.index < 1 || shard.index > partitions.length)
      throw new Error("Invalid browser shard index");
    console.log(
      `Measured browser shard ${shard.index}/${shard.count}: ${partitions[shard.index - 1]!.length}/${files.length} specs; ${specs.filter((spec) => spec.key in costs.seconds).length} recorded weights, ${specs.filter((spec) => !(spec.key in costs.seconds)).length} positive defaults`,
    );
    return partitions[shard.index - 1]!.map((spec) => spec.file);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    if (files.length <= 1) return files;
    const costs = readBrowserCosts();
    const specs = files.map((file) => {
      const id = specIdentity(file);
      return {
        ...id,
        groupOrder: file.project.config?.sequence?.groupOrder ?? 0,
        weight: costs.seconds[id.key] ?? UNKNOWN_BROWSER_SECONDS,
      };
    });
    const projectTotals = new Map<string, number>();
    for (const spec of specs) {
      projectTotals.set(spec.project, (projectTotals.get(spec.project) ?? 0) + spec.weight);
    }
    return specs
      .sort(
        (a, b) =>
          a.groupOrder - b.groupOrder ||
          (projectTotals.get(b.project) ?? 0) - (projectTotals.get(a.project) ?? 0) ||
          a.project.localeCompare(b.project) ||
          b.weight - a.weight ||
          a.key.localeCompare(b.key),
      )
      .map((spec) => spec.file);
  }
}
