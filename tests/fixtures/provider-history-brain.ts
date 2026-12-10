import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { git } from "../../packages/core/tests/git-fixture.js";

export { git };
export function fixtureBrain(scratch: string, scenario: string): string {
  const brain = join(scratch, scenario);
  cpSync(resolve("packages/core/fixtures/corpus"), brain, { recursive: true });
  const config = join(brain, "brain.config.ts");
  writeFileSync(config, readFileSync(config, "utf8").replace('"@schlessera/brain"', JSON.stringify(resolve("packages/core/src/index.ts"))));
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes/raft.md"), "---\ntype: note\n---\nOdysseus repairs the raft.\n");
  writeFileSync(join(brain, ".gitignore"), ".brain/\n.brain-kit-ui/\nworkspaces/\nbrain.db*\n");
  git(brain, "init", "-b", "main"); git(brain, "add", "."); git(brain, "commit", "-m", "Odysseus prepares the voyage");
  return brain;
}
/**
 * A turn's data tree (#2848), as admission copies it: a new host directory
 * for every turn, mounted at the same fixed worker path, so nothing the
 * provider sees may depend on where the host keeps it.
 */
export function turnDataTree(scratch: string, brain: string, scenario: string, turn: number): { root: string; index: string } {
  const root = join(scratch, `data-${scenario}-${turn}`), index = join(scratch, `data-index-${scenario}-${turn}`);
  cpSync(brain, root, { recursive: true, filter: source => !source.startsWith(join(brain, ".git")) });
  mkdirSync(join(root, ".brain-index"), { recursive: true }); mkdirSync(index, { recursive: true });
  return { root, index };
}
export function changeRepository(brain: string, turn: number): void {
  writeFileSync(join(brain, "notes/raft.md"), `Odysseus repairs mast ${turn}.\n`);
  git(brain, "add", "notes/raft.md"); git(brain, "commit", "-m", `Odysseus repairs mast ${turn}`);
  writeFileSync(join(brain, `sail-${turn}.md`), "Athena checks the sail.\n");
}
