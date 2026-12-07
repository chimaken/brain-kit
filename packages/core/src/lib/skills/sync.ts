/**
 * `syncSkills(ctx)` — materialize discovered skills into `.agents/skills/` and
 * run the per-agent emitters.
 *
 * Layering vs the shell original (`scripts/hooks/sync-skills`): that script had
 * only one skill home (`.agents/skills/`) and did two things — link CLI bins
 * into ~/.local/bin, and symlink `.agents/skills` → `.claude/skills`. Here:
 *
 *   - The `.claude/skills` symlinks + junction fallback + stale pruning move
 *     verbatim into emitters/claude.ts (the default emitter).
 *   - The bin-link helper is `installBinLinks()` below (brain only; the source's
 *     whatsup/sync links were personal and are intentionally dropped).
 *   - NEW: package skills (core + modules) are materialized into `.agents/skills`
 *     as symlinks so the canonical home is complete before emitters run. Local
 *     skills already live there as real directories and are never touched.
 *     Stale symlinks (removed skills / old package paths) are pruned.
 */

import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { existsSync, mkdirSync, rmSync } from "fs";
import { join, relative, sep } from "path";

import { resolveEnv } from "../../config/env.js";

import type { SkillEmitter } from "../seams.js";
import { discoverSkills, type DiscoverOptions, type SkillSources } from "./discover.js";
import { selectCoreSkills } from "./core-installation.js";
import { claudeEmitter } from "./emitters/claude.js";
import { isSymlink, linkSkillsInto, makeLink, normalizeLinkTarget, readLink } from "./fs-links.js";

export interface SyncOptions extends DiscoverOptions {
  /** Emitters to run after materializing. Default: [claudeEmitter]. */
  emitters?: SkillEmitter[];
}

export interface SyncResult {
  /** Package skills newly linked (or re-pointed) into `.agents/skills` this run. */
  materialized: string[];
  /** Stale `.agents/skills` symlinks removed this run. */
  pruned: string[];
  warnings: string[];
  emitters: { agent: string; written: string[]; removed: string[] }[];
}

export function syncSkills(ctx: SkillSources, opts: SyncOptions = {}): SyncResult {
  const core = selectCoreSkills(ctx.root, opts.coreSkillsDir);
  if (core.warning) return { materialized: [], pruned: [], warnings: [core.warning], emitters: [] };
  const { skills, warnings } = discoverSkills(ctx, opts);

  const root = ctx.root;
  const agentsSkillsDir = join(root, ".agents", "skills");

  // Local skills already live there as real directories; package skills are
  // linked in. A symlink naming no package skill (a removed skill, a renamed
  // package) is pruned.
  const linking = linkSkillsInto(
    agentsSkillsDir,
    skills
      .filter((skill) => skill.source !== "local")
      .map((skill) => ({
        name: skill.name,
        target: linkTargetFor(agentsSkillsDir, skill.dir, root),
      })),
  );
  for (const name of linking.skipped)
    warnings.push(`.agents/skills/${name} exists and is not a symlink; leaving it as-is`);
  for (const name of linking.failed) warnings.push(`could not link skill "${name}"`);
  const materialized = linking.linked;
  const pruned = linking.pruned;

  const emitters = opts.emitters ?? [claudeEmitter];
  const emitterResults = emitters.map((e) => {
    const { written, removed, warnings: emitted = [] } = e.emit(skills, root);
    for (const w of emitted) warnings.push(`${e.agent} emitter: ${w}`);
    return { agent: e.agent, written, removed };
  });

  return { materialized, pruned, warnings, emitters: emitterResults };
}

/** Relative link when the skill lives inside the repo, absolute otherwise. */
function linkTargetFor(agentsSkillsDir: string, skillDir: string, root: string): string {
  const inside = isWithin(root, skillDir, { separator: sep });
  return inside ? relative(agentsSkillsDir, skillDir) : skillDir;
}

// ---------------------------------------------------------------------------
// bin links
// ---------------------------------------------------------------------------

export interface BinLinkResult {
  linked: string[];
  warnings: string[];
}

/**
 * Symlink `brain` into ~/.local/bin (honoring XDG_BIN_HOME), pointing at the
 * repo's pinned CLI (`node_modules/.bin/brain`). The reference implementation
 * also linked `whatsup` and `sync`; those were repo-specific wrappers and are
 * intentionally dropped from the portable installer.
 */
export function installBinLinks(root: string): BinLinkResult {
  const linked: string[] = [];
  const warnings: string[] = [];

  const binDir = resolveEnv().binDir;
  mkdirSync(binDir, { recursive: true });

  const target = join(root, "node_modules", ".bin", "brain");
  if (!existsSync(target)) {
    warnings.push(`brain CLI not found at ${target}; run \`bun install\` first`);
    return { linked, warnings };
  }

  const link = join(binDir, "brain");
  if (isSymlink(link)) {
    if (normalizeLinkTarget(readLink(link) ?? "") === normalizeLinkTarget(target)) {
      return { linked, warnings }; // already correct
    }
    rmSync(link);
  } else if (existsSync(link)) {
    warnings.push(`${link} exists and is not a symlink; leaving it as-is`);
    return { linked, warnings };
  }

  if (makeLink(target, link, false)) linked.push("brain");
  else warnings.push(`could not link brain into ${binDir}`);

  return { linked, warnings };
}
