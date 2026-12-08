import { existsSync, lstatSync, readFileSync } from "fs";
import { join } from "path";
import { brainRelativeArgument, safeResolve, writeFileSafely } from "@schlessera/brain/module";
import type { CommandContext, CommandModule } from "@schlessera/brain";
import { readTravelCorpus } from "./content.js";
import type { TravelConfig } from "./module.js";

const HELP = `brain travel — journey, day-trip and place foundations

  travel validate              Check canonical formats, references and assets
  travel migrate [--dry-run]    Move legacy speaking travelParty without changing content
  travel photo <files> --to <dir>  Create reduced JPEG copies without metadata
              [--name <descriptor>] [--date YYYY-MM-DD] [--force-date]
  travel route <url|file> --to <dir> [--trim-start-m N] [--trim-end-m N]
              [--name <label>] [--date YYYY-MM-DD]
                               Normalize GPX/Komoot geometry, report metrics, trim distance
  travel sync [--check]        Regenerate the trip and place registries (--check writes nothing)

Flags: --json  emit the documented envelope; --human  display photo paths and dimensions`;

async function migrate(
  root: string,
  dryRun: boolean,
): Promise<{ path: string; changed: boolean; dry_run: boolean }> {
  // This is an explicit source migration, not a second effective-config reader.
  // Normal commands use ctx.config. Never serialize evaluated TS configuration.
  const name = existsSync(join(root, "brain.config.ts")) ? "brain.config.ts" : "brain.config.json";
  const original = join(root, name);
  if (!existsSync(original))
    throw new Error("No canonical brain.config found; enable the travel module before migrating.");
  if (lstatSync(original).isSymbolicLink())
    throw new Error("Config is a symlink; no changes made. Migrate the actual config explicitly.");
  const path = safeResolve(root, name);
  if (!path) throw new Error("Config escapes the brain root; no changes made.");
  // #528 shipped JSON settings precedence and the shared validated writer.
  // This source-only migration still refuses saved settings; never overwrite them.
  for (const module of ["speaking", "travel"]) {
    if (existsSync(join(root, "settings", `${module}.json`))) {
      throw new Error(
        `settings/${module}.json already exists; no changes made. Review canonical config and saved settings precedence, then follow the manual upgrade in the travel guide (packages/module-travel/README.md, "Upgrade from speaking").`,
      );
    }
  }
  const source = readFileSync(path, "utf8");
  const { planTravelConfigMigration } = await import("./migration.js");
  const plan = planTravelConfigMigration(source, name.endsWith(".ts") ? "ts" : "json");
  if (plan.changed && !dryRun) {
    if (readFileSync(path, "utf8") !== source)
      throw new Error("Config changed during migration; no changes made. Run the migration again.");
    writeFileSafely(path, plan.source);
  }
  return { path: name, changed: plan.changed, dry_run: dryRun };
}

async function runSync(args: string[], ctx: CommandContext<TravelConfig>): Promise<number> {
  if (args.some((arg) => arg !== "--json" && arg !== "--human" && arg !== "--check")) {
    console.error(`Unknown travel argument.\n${HELP}`);
    return 1;
  }
  const check = args.includes("--check");
  const { planTravelSync, applyTravelSync } = await import("./sync.js");
  const plan = planTravelSync(ctx.root, ctx.taxonomy, new Date().toISOString().slice(0, 10));
  if (plan.issues.length) {
    for (const issue of plan.issues) console.error(`${issue.file}: ${issue.message}`);
    console.error(
      "Travel registries not synced; nothing written. Fix the records above, then run brain travel sync again.",
    );
    return 1;
  }
  let files: string[];
  if (check) files = plan.files.filter((file) => file.next !== null).map((file) => file.path);
  else {
    try {
      files = applyTravelSync(ctx.root, plan);
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  }
  if (ctx.json) console.log(JSON.stringify({ sync: { check, files } }, null, 2));
  else if (!files.length) console.log("Travel registries are current.");
  else for (const file of files) console.log(`  ${check ? "stale" : "wrote"}  ${file}`);
  return check && files.length ? 1 : 0;
}

const command: CommandModule<TravelConfig> = {
  summary:
    "Validate travel content, migrate travel configuration, prepare photo copies, import routes and sync registries",
  helpBlock: HELP,
  async run(args: string[], ctx: CommandContext<TravelConfig>): Promise<number> {
    const sub = args[0];
    if (sub === "photo") {
      try {
        const files: string[] = [];
        let to: string | undefined,
          name: string | undefined,
          date: string | undefined,
          forceDate = false;
        const seen = new Set<string>();
        for (let i = 1; i < args.length; i++) {
          const arg = args[i];
          if (arg === "--") {
            files.push(...args.slice(i + 1));
            break;
          }
          if (arg === "--json" || arg === "--human") continue;
          if (arg === "--force-date") {
            if (seen.has(arg)) throw new Error("Duplicate --force-date.");
            seen.add(arg);
            forceDate = true;
          } else if (arg === "--to" || arg === "--name" || arg === "--date") {
            if (seen.has(arg)) throw new Error(`Duplicate ${arg}.`);
            seen.add(arg);
            const value = args[++i];
            if (!value || value.startsWith("--") || (arg === "--to" && value.startsWith("-")))
              throw new Error(`${arg} requires a value.`);
            if (arg === "--to") to = value;
            else if (arg === "--name") name = value;
            else date = value;
          } else if (arg.startsWith("-"))
            throw new Error(
              "Unknown photo argument: " + arg + ". Use -- before a filename starting with a dash.",
            );
          else files.push(arg);
        }
        if (!files.length || to === undefined)
          throw new Error(
            "Usage: brain travel photo <files> --to <dir> [--name <descriptor>] [--date YYYY-MM-DD] [--force-date] [--json]",
          );
        const { preparePhotos } = await import("./photo.js");
        const photo = await preparePhotos(ctx.root, files, brainRelativeArgument(ctx.root, to), {
          name,
          date,
          forceDate,
        });
        if (ctx.json) console.log(JSON.stringify({ photo }, null, 2));
        else {
          for (const file of photo.files)
            console.log(
              file.source + " → " + file.output + " (" + file.width + "×" + file.height + ")",
            );
          for (const error of photo.errors) console.error(error.source + ": " + error.message);
        }
        return photo.errors.length ? 2 : 0;
      } catch (error) {
        console.error((error as Error).message);
        return 1;
      }
    }
    if (sub === "route")
      return (await import("./route.js")).runRoute(args.slice(1), ctx.root, ctx.json);
    if (sub === "sync") return runSync(args.slice(1), ctx);
    if (sub !== "validate" && sub !== "migrate") {
      console.error(HELP);
      return 1;
    }
    if (
      args
        .slice(1)
        .some(
          (arg) =>
            arg !== "--json" && arg !== "--human" && !(sub === "migrate" && arg === "--dry-run"),
        )
    ) {
      console.error(`Unknown travel argument.\n${HELP}`);
      return 1;
    }
    if (sub === "validate") {
      const corpus = readTravelCorpus(ctx.root, ctx.taxonomy);
      const validation = {
        valid: !corpus.issues.length,
        files: corpus.documents.size,
        issues: corpus.issues,
      };
      if (ctx.json) console.log(JSON.stringify({ validation }, null, 2));
      else {
        for (const issue of validation.issues) console.log(`${issue.file}: ${issue.message}`);
        console.log(
          validation.valid
            ? `${validation.files} travel documents valid.`
            : `${validation.issues.length} travel validation errors.`,
        );
      }
      return validation.valid ? 0 : 1;
    }
    try {
      const migration = await migrate(ctx.root, args.includes("--dry-run"));
      if (ctx.json) console.log(JSON.stringify({ migration }, null, 2));
      else
        console.log(
          migration.changed
            ? `${migration.dry_run ? "Would migrate" : "Migrated"} travelParty in ${migration.path}; content paths and bytes are unchanged.`
            : "Travel configuration already migrated; nothing changed.",
        );
      return 0;
    } catch (error) {
      console.error((error as Error).message);
      return 1;
    }
  },
};
export default command;
