import { createFixtureMaintenanceHost } from "./helpers/worker-startup-view-fixture.js";
/**
 * A mask beside an image in the scratch area (#310) lands in scratch too,
 * and is held to its rules: git must exclude the directory, a symlinked
 * scratch is refused, the write never goes through a planted link, and the
 * host's prune runs afterwards.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, dirname, join } from "path";

import {
  assertScratchMask as productionAssertScratchMask,
  claudeMaskFilename,
  claudeReportedMaskPath,
  handleRequestImageMask,
  writeScratchMask as productionWriteScratchMask,
} from "../src/server/bridge-tools/mask";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

let root: string;
const SCRATCH = ".brain/scratch";
const outsides: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "brain-mask-scratch-"));
  Bun.spawnSync(["git", "-C", root, "init", "-q"]);
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
  mkdirSync(join(root, SCRATCH), { recursive: true });
  writeFileSync(join(root, SCRATCH, "draft.png"), "png");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "assets", "photo.png"), "png");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const dir of outsides.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ignore = () => writeFileSync(join(root, ".gitignore"), "node_modules\n.brain/scratch/\n");

function bridgeWith(pruned: number[]): BackendBridge {
  return {
    requestMask: async () => new Uint8Array([1, 2, 3]),
    pruneScratch: async () => {
      pruned.push(Date.now());
    },
  } as unknown as BackendBridge;
}

const mask = async (imagePath: string, bridge: BackendBridge = bridgeWith([])) => {
  const maintenance = createFixtureMaintenanceHost(root);
  try {
    return await handleRequestImageMask({ imagePath, instruction: "the sky" }, bridge, {
      brainPath: root,
      maskFilename: claudeMaskFilename,
      reportMaskPath: claudeReportedMaskPath,
      maintenance,
    });
  } finally {
    maintenance.cleanup();
  }
};

describe("request_image_mask into scratch", () => {
  test("an unavailable synchronous maintenance reader does not claim the valid ignore rule is missing", () => {
    ignore();
    const rootReal = realpathSync(root);
    let failure: unknown;
    try {
      productionAssertScratchMask(
        rootReal,
        `${SCRATCH}/draft-mask.png`,
        join(rootReal, SCRATCH, "draft-mask.png"),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message, "SYNC_QUERY_UNAVAILABLE_IS_NOT_NONIGNORED").toContain(
      "Cannot verify",
    );
    expect((failure as Error).message).not.toMatch(/not gitignored|brain doctor/);
    expect(existsSync(join(root, SCRATCH, "draft-mask.png"))).toBe(false);
  });
  test("nested scratch targets retain bytes, exact replacement mode, reporting and one prune", async () => {
    ignore();
    mkdirSync(join(root, SCRATCH, "drafts"));
    writeFileSync(join(root, SCRATCH, "drafts", "draft.png"), "png");
    const target = join(root, SCRATCH, "drafts", "draft-mask.png");
    writeFileSync(target, "old");
    fs.chmodSync(target, 0o600);
    const pruned: number[] = [];
    const payload = await mask(`${SCRATCH}/drafts/draft.png`, bridgeWith(pruned));
    expect(payload.maskPath).toBe(`${SCRATCH}/drafts/draft-mask.png`);
    expect(readFileSync(target)).toEqual(Buffer.from([1, 2, 3]));
    expect(fs.statSync(target).mode & 0o7777).toBe(0o600);
    expect(pruned).toHaveLength(1);
    expect(readdirSync(join(root, SCRATCH, "drafts")).sort()).toEqual([
      "draft-mask.png",
      "draft.png",
    ]);
  });

  test("a supplied mask application receives the exact request and bypasses fallback writes and prune", async () => {
    const pruned: number[] = [];
    const applied: unknown[] = [];
    const bridge = bridgeWith(pruned);
    bridge.applyImageMask = async (input) => {
      applied.push(input);
      writeFileSync(join(root, SCRATCH, "draft-mask.png"), input.png);
      return { ok: true, message: "Fixture application", changes: [] };
    };
    const payload = await mask(`${SCRATCH}/draft.png`, bridge);
    expect(applied).toEqual([
      {
        imagePath: `${SCRATCH}/draft.png`,
        maskPath: `${SCRATCH}/draft-mask.png`,
        png: new Uint8Array([1, 2, 3]),
      },
    ]);
    expect(payload.maskPath).toBe(`${SCRATCH}/draft-mask.png`);
    expect(readFileSync(join(root, SCRATCH, "draft-mask.png"))).toEqual(Buffer.from([1, 2, 3]));
    expect(pruned).toEqual([]);
  });
  test("refuses while the scratch directory is not gitignored, naming the fix, and writes nothing", async () => {
    await expect(mask(`${SCRATCH}/draft.png`)).rejects.toThrow(
      /not gitignored as a directory.*brain doctor --fix/s,
    );
    expect(existsSync(join(root, SCRATCH, "draft-mask.png"))).toBe(false);
  });

  test("a rule that excludes the files but not the directory is refused too", async () => {
    writeFileSync(join(root, ".gitignore"), ".brain/scratch/*\n!.brain/scratch/draft-mask.png\n");
    await expect(mask(`${SCRATCH}/draft.png`)).rejects.toThrow(/not gitignored as a directory/);
    expect(existsSync(join(root, SCRATCH, "draft-mask.png"))).toBe(false);
  });

  test("once ignored, the mask lands beside the draft, and the host's prune runs", async () => {
    ignore();
    const pruned: number[] = [];
    const payload = await mask(`${SCRATCH}/draft.png`, bridgeWith(pruned));
    expect(payload.maskPath).toBe(`${SCRATCH}/draft-mask.png`);
    expect(readFileSync(join(root, SCRATCH, "draft-mask.png"))).toEqual(Buffer.from([1, 2, 3]));
    expect(pruned).toHaveLength(1);
    expect(readdirSync(join(root, SCRATCH)).sort()).toEqual(["draft-mask.png", "draft.png"]);
  });

  test("a mask outside scratch is not its business, and does not prune", async () => {
    const pruned: number[] = [];
    const payload = await mask("assets/photo.png", bridgeWith(pruned));
    expect(payload.maskPath).toBe("assets/photo-mask.png");
    expect(existsSync(join(root, "assets", "photo-mask.png"))).toBe(true);
    expect(pruned).toHaveLength(0);
  });

  test("outside scratch too, a mask never writes through a link: a symlink at its name is refused, the target untouched", async () => {
    // The mask's name resolves to another content file through the link;
    // resolveInRepo allows it (contained), the write refuses it.
    writeFileSync(join(root, "assets", "other.png"), "keep me");
    symlinkSync("other.png", join(root, "assets", "photo-mask.png"));
    await expect(mask("assets/photo.png")).rejects.toThrow(/symlink/);
    expect(readFileSync(join(root, "assets", "other.png"), "utf8")).toBe("keep me");
    expect(readlinkSync(join(root, "assets", "photo-mask.png"))).toBe("other.png");
  });

  test("a replaced mask keeps its exact mode, in scratch and outside it", async () => {
    ignore();
    for (const rel of [`${SCRATCH}/draft-mask.png`, "assets/photo-mask.png"]) {
      writeFileSync(join(root, rel), "old");
      fs.chmodSync(join(root, rel), 0o600);
    }
    await mask(`${SCRATCH}/draft.png`);
    await mask("assets/photo.png");
    for (const rel of [`${SCRATCH}/draft-mask.png`, "assets/photo-mask.png"]) {
      expect(readFileSync(join(root, rel))).toEqual(Buffer.from([1, 2, 3]));
      expect(fs.statSync(join(root, rel)).mode & 0o7777).toBe(0o600);
    }
  });

  test("a symlinked scratch is refused even when ignored", () => {
    ignore();
    rmSync(join(root, SCRATCH), { recursive: true, force: true });
    symlinkSync(join("..", "assets"), join(root, SCRATCH));
    const rootReal = realpathSync(root);
    expect(() =>
      assertScratchMask(
        rootReal,
        `${SCRATCH}/draft-mask.png`,
        join(rootReal, "assets", "draft-mask.png"),
      ),
    ).toThrow(/redirected by a symlink/);
  });

  test("a planted link at the mask's name is refused, and its target is untouched", async () => {
    // A link out of the brain is already refused by containment; one to a
    // content file inside it is contained, and is the case the write
    // primitive exists for: writing through it would overwrite content.
    ignore();
    const victim = join(root, "assets", "photo.png");
    writeFileSync(victim, "keep me");
    symlinkSync(join("..", "..", "assets", "photo.png"), join(root, SCRATCH, "draft-mask.png"));
    await expect(mask(`${SCRATCH}/draft.png`)).rejects.toThrow(/is a symlink/);
    expect(readFileSync(victim, "utf8")).toBe("keep me");
    expect(readlinkSync(join(root, SCRATCH, "draft-mask.png"))).toBe(
      join("..", "..", "assets", "photo.png"),
    );
  });

  test("a nested directory swapped for a link before the write is refused, and nothing lands outside", () => {
    ignore();
    const outside = mkdtempSync(join(tmpdir(), "brain-outside-"));
    outsides.push(outside);
    const rootReal = realpathSync(root);
    symlinkSync(outside, join(root, SCRATCH, "nested"));
    expect(() =>
      writeScratchMask(
        rootReal,
        join(rootReal, SCRATCH, "nested", "x-mask.png"),
        new Uint8Array([1]),
      ),
    ).toThrow(/not a directory of its own/);
    expect(readdirSync(outside)).toEqual([]);
  });

  test("a directory swapped for a link after the temporary file was written is refused, and the outside files are untouched", () => {
    ignore();
    const outside = mkdtempSync(join(tmpdir(), "brain-outside-"));
    outsides.push(outside);
    writeFileSync(join(outside, "x-mask.png"), "keep me");
    const rootReal = realpathSync(root);
    const nested = join(rootReal, SCRATCH, "nested");
    mkdirSync(nested);
    const real = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((
      path: fs.PathLike,
      flags: unknown,
      mode?: unknown,
    ) => {
      const fd = real(path, flags as never, mode as never);
      if (
        basename(String(path)).startsWith(".x-mask.png.") &&
        realpathSync(dirname(String(path))) === nested
      ) {
        writeFileSync(join(outside, basename(String(path))), "outside tmp");
        rmSync(nested, { recursive: true, force: true });
        symlinkSync(outside, nested);
      }
      return fd;
    }) as typeof fs.openSync);
    try {
      expect(() =>
        writeScratchMask(rootReal, join(nested, "x-mask.png"), new Uint8Array([9])),
      ).toThrow(/no longer a directory of its own/);
    } finally {
      spy.mockRestore();
    }
    expect(readFileSync(join(outside, "x-mask.png"), "utf8")).toBe("keep me");
    const outsideTmp = readdirSync(outside).filter((f) => f.startsWith(".x-mask.png."));
    expect(outsideTmp).toHaveLength(1);
    expect(readFileSync(join(outside, outsideTmp[0]), "utf8")).toBe("outside tmp");
  });

  test("outside a git repository the ignore line is required all the same, and a later negation cancels it", () => {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    const rootReal = realpathSync(root);
    const target = join(rootReal, SCRATCH, "draft-mask.png");
    expect(() => assertScratchMask(rootReal, `${SCRATCH}/draft-mask.png`, target)).toThrow(
      /not gitignored/,
    );
    writeFileSync(join(root, ".gitignore"), ".brain/scratch/\n");
    expect(() => assertScratchMask(rootReal, `${SCRATCH}/draft-mask.png`, target)).not.toThrow();
    writeFileSync(join(root, ".gitignore"), ".brain/scratch/\n!.brain/scratch/\n");
    expect(() => assertScratchMask(rootReal, `${SCRATCH}/draft-mask.png`, target)).toThrow(
      /not gitignored/,
    );
  });
});

function assertScratchMask(...args: Parameters<typeof productionAssertScratchMask>) {
  const maintenance = createFixtureMaintenanceHost(args[0]);
  try {
    return productionAssertScratchMask(args[0], args[1], args[2], maintenance);
  } finally {
    maintenance.cleanup();
  }
}
function writeScratchMask(...args: Parameters<typeof productionWriteScratchMask>) {
  const maintenance = createFixtureMaintenanceHost(args[0]);
  try {
    return productionWriteScratchMask(args[0], args[1], args[2], maintenance);
  } finally {
    maintenance.cleanup();
  }
}
