/**
 * Every `capture.json` must describe the bytes actually committed next to it.
 *
 * The records started out hand-maintained and drifted within a day: nine of
 * ten `excerpt_bytes` were the length of the string before the writer
 * normalised its trailing whitespace, and the one fixture claiming to BE a
 * complete response was eight bytes shorter than the response it named. None
 * of that is visible by reading — a byte count is exactly the kind of fact
 * nobody re-checks — and four issues downstream take these fixtures as their
 * premise.
 *
 * `measure-boards.ts --seal` rewrites the byte facts from disk. This is the
 * part that matters: a generator only helps whoever remembers to run it.
 */
import { describe, expect, test } from "bun:test";
import { tempDirs } from "../../../tests/helpers/temp";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { serializeCaptureRecord } from "../scripts/capture-record.js";

const tempDir = tempDirs();

const FIXTURES = join(import.meta.dir, "fixtures");
const BOARDS = join(FIXTURES, "boards");

/**
 * What sits beside a record and is not one of the bytes it describes. These
 * are structural: any record directory may hold them.
 * README.md also keeps the README-only boards/ directory from qualifying
 * as a capture directory that would need its own capture.json.
 */
const NOT_A_FIXTURE = new Set(["capture.json", "README.md"]);

/**
 * Single files, by path under `fixtures/`, that are test data rather than
 * captures. Unlike `NOT_A_FIXTURE` these name ONE file each, so a file with
 * the same name anywhere else is still a fixture that needs a record.
 *
 * `criteria.md` is the scoring-criteria input `jobs-score.test.ts` reads, and
 * the only file directly in `fixtures/`. It is why the root is not a fixture
 * directory today. If it moves, move this entry with it: a test below fails
 * while an entry names a file that is not there.
 */
const NOT_A_CAPTURE = new Set(["criteria.md"]);

/**
 * The fixture files directly in `dir` — the bytes its record must describe.
 *
 * Everything that is not a directory counts, symlinks included: a symlinked
 * capture is still bytes a test reads, and dropping it here would let it in
 * without a record.
 */
function fixtureFilesIn(dir: string, root = FIXTURES): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !NOT_A_FIXTURE.has(name) && !NOT_A_CAPTURE.has(join(dir, name)));
}

/**
 * Where a fixture's bytes came from.
 *
 * `captured` is the original and the default: a verbatim slice of what a real
 * site served, described by a vantage point. `constructed` exists because one
 * thing this suite has to test cannot be captured at all — what a HEALTHY
 * board serves on a day it has no postings (#37). Nobody can go and record
 * that, and a constructed body given a URL and an egress country would be a
 * record that lies. So it says what it is, and carries the reason instead.
 *
 * The byte facts are checked for both. A constructed fixture rots the same
 * way: its README and the test reading it both describe bytes nobody re-hashes.
 */
type Provenance = "captured" | "constructed";

interface Capture {
  fixture: string;
  source: string;
  provenance?: Provenance;
  /** Constructed only: why these bytes exist and what they stand for. */
  why?: string;
  /** Captured only. */
  url?: string;
  transport?: "http" | "rendered";
  captured_at_utc?: string;
  egress_country?: string;
  user_agent?: string;
  excerpt_bytes: number;
  excerpt_sha256: string;
  full_response_bytes: number | null;
  full_response_sha256: string | null;
}

/** Absent means captured — every record written before #37 is one. */
function provenanceOf(capture: Capture): Provenance {
  return capture.provenance ?? "captured";
}

/**
 * Every directory under `fixtures/` that holds captured bytes.
 *
 * Found by the FIXTURES it holds, never by the record beside them. Listing the
 * board directories was what made a missing `capture.json` fail this suite,
 * and a walk that looks for `capture.json` instead would quietly drop a
 * directory the moment its record went missing — turning the one check nobody
 * can do by reading into a check that disables itself.
 *
 * The walk exists because the captures are no longer one shape: #34's are
 * organised by the JSON-LD shape they demonstrate rather than by board, so
 * they sit beside `boards/` instead of inside it, and the next such directory
 * is covered on the day it lands rather than the day someone remembers.
 *
 * The `fixtures/` root is judged like every other directory, and is reported
 * as `.`. It does not qualify today only because the one file directly in it,
 * `criteria.md`, is named in `NOT_A_CAPTURE`; a capture written there is
 * covered, and fails for having no record, the day it lands.
 */
function fixtureDirs(root = FIXTURES): string[] {
  const dirs: string[] = [];
  const walk = (relative: string): void => {
    const dir = relative || ".";
    if (fixtureFilesIn(dir, root).length > 0) dirs.push(dir);
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
      if (entry.isDirectory()) walk(relative ? join(relative, entry.name) : entry.name);
    }
  };
  walk("");
  return dirs.sort();
}

/** A fixture directory as a path from the package, so the root has a name. */
function recordLabel(dir: string): string {
  return join("tests/fixtures", dir);
}

function capturesOf(dir: string): Capture[] {
  return (
    JSON.parse(readFileSync(join(FIXTURES, dir, "capture.json"), "utf-8")) as {
      captures: Capture[];
    }
  ).captures;
}

/**
 * A trimmed JSON-LD fixture must not claim entries it does not carry.
 *
 * Both structured-data fixtures were cut down, and both kept the served
 * `numberOfItems` — 15 against 12, 19 against 3. #34's mapper is pointed at
 * them, and "the list says 15 and I found 12" is precisely the kind of thing a
 * mapper is entitled to treat as a parse failure.
 */
describe("trimmed JSON-LD fixtures", () => {
  const structured = [
    ["remotelyde", "listing.html"],
    ["builtin", "listing-jsonld.html"],
  ] as const;

  for (const [board, fixture] of structured) {
    test(`${board}/${fixture} declares the number of entries it has`, () => {
      const html = readFileSync(join(BOARDS, board, fixture), "utf-8");
      const json = html.slice(html.indexOf(">") + 1, html.lastIndexOf("</script>"));
      const lists: Array<{ numberOfItems?: number; itemListElement: unknown[] }> = [];
      const walk = (node: unknown): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node || typeof node !== "object") return;
        const record = node as Record<string, unknown>;
        if (record["@type"] === "ItemList") {
          lists.push(record as unknown as { numberOfItems?: number; itemListElement: unknown[] });
        }
        Object.values(record).forEach(walk);
      };
      walk(JSON.parse(json));

      // A list that declares no count passes the comparison vacuously, so the
      // fixture must carry at least one list that does.
      const declared = lists.filter((list) => list.numberOfItems !== undefined);
      expect(declared.length).toBeGreaterThan(0);
      for (const list of declared) expect(list.numberOfItems).toBe(list.itemListElement.length);
    });
  }
});

describe("which directories the guard covers", () => {
  /** Build a throwaway fixtures tree from `{ "relative/path": "content" }`. */
  function tree(files: Record<string, string>): string {
    const root = tempDir("fixture-walk-");
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return root;
  }

  test("a capture placed directly in fixtures/ makes the root a fixture directory", () => {
    const root = tree({ "criteria.md": "---\n", "stray.html": "<html></html>" });
    expect(fixtureDirs(root)).toContain(".");
  });

  test("criteria.md alone does not make the root a fixture directory", () => {
    const root = tree({ "criteria.md": "---\n", "boards/x/page.html": "<html></html>" });
    expect(fixtureDirs(root)).toEqual([join("boards", "x")]);
  });

  test("a file named criteria.md anywhere else is still a fixture", () => {
    // The exemption is one path, not a name: a capture that happens to be
    // called criteria.md under boards/ needs a record like any other.
    const root = tree({ "criteria.md": "---\n", "boards/x/criteria.md": "<html></html>" });
    expect(fixtureDirs(root)).toEqual([join("boards", "x")]);
  });

  test("a recorded capture at the root is judged by its files, not its subdirectories", () => {
    const root = tree({
      "criteria.md": "---\n",
      "stray.html": "<html></html>",
      "boards/x/page.html": "<html></html>",
    });
    expect(fixtureFilesIn(".", root)).toEqual(["stray.html"]);
  });

  test("a symlinked capture still needs a record", () => {
    const root = tree({ "boards/x/page.html": "<html></html>" });
    symlinkSync(join(root, "boards/x/page.html"), join(root, "boards/x/linked.html"));
    expect(fixtureFilesIn(join("boards", "x"), root).sort()).toEqual(["linked.html", "page.html"]);
  });

  test("every NOT_A_CAPTURE entry names a file that is really there", () => {
    // Otherwise moving criteria.md leaves an entry that protects nothing.
    for (const path of NOT_A_CAPTURE) expect(existsSync(join(FIXTURES, path)), path).toBe(true);
  });

  test("the root is reported by a name a reader can find", () => {
    expect(recordLabel(".")).toBe("tests/fixtures");
    expect(recordLabel(join("boards", "dice"))).toBe("tests/fixtures/boards/dice");
  });
});

describe("capture records", () => {
  test("some fixture is a whole response, so that check is not dead", () => {
    // The check above `continue`s past an excerpt, which is nine of the ten
    // captures. If the tenth ever stops being a complete response the check
    // becomes unreachable and reads as coverage it is not providing.
    const whole = fixtureDirs()
      .flatMap(capturesOf)
      .filter((c) => c.full_response_bytes !== null && c.excerpt_bytes === c.full_response_bytes);
    expect(whole.length).toBeGreaterThan(0);
  });

  test("every directory holding fixtures has a record, and none is empty", () => {
    const dirs = fixtureDirs();
    expect(dirs.length).toBeGreaterThan(0);
    // These names deliberately couple the guard to both fixture shapes: a
    // walk silently narrowed back to boards alone must fail this assertion.
    expect(dirs.some((dir) => dir.startsWith("boards"))).toBe(true);
    expect(dirs).toContain("jsonld");
    expect(dirs).toContain("reporting");
    for (const dir of dirs) {
      // Named here rather than left to throw out of `capturesOf`, because
      // "this directory has no record" is the failure this guard exists for.
      expect(
        existsSync(join(FIXTURES, dir, "capture.json")),
        `${recordLabel(dir)} has no capture.json`,
      ).toBe(true);
      expect(capturesOf(dir).length).toBeGreaterThan(0);
    }
  });

  for (const board of fixtureDirs()) {
    describe(recordLabel(board), () => {
      test("every recorded fixture exists, and its bytes match the record", () => {
        for (const capture of capturesOf(board)) {
          const bytes = readFileSync(join(FIXTURES, board, capture.fixture));
          expect(capture.excerpt_bytes).toBe(bytes.byteLength);
          expect(capture.excerpt_sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
        }
      });

      test("the record is committed in the form --seal writes", () => {
        // Otherwise the next `--seal` over this root rewrites a file nobody
        // meant to touch: `reporting/` once carried `\u2014` escapes that a
        // reseal turned into literal em dashes (#237).
        const committed = readFileSync(join(FIXTURES, board, "capture.json"), "utf-8");
        expect(serializeCaptureRecord(JSON.parse(committed))).toBe(committed);
      });

      test("every committed fixture is recorded", () => {
        const recorded = new Set(capturesOf(board).map((c) => c.fixture));
        const onDisk = fixtureFilesIn(board);
        expect([...onDisk].sort()).toEqual([...recorded].sort());
      });

      test("the vantage point is stated, and names no host or address", () => {
        for (const capture of capturesOf(board)) {
          // No IP in either kind of record. An address or a host name would be
          // personal infrastructure, and the leakage gate does not know what
          // an IP is.
          expect(JSON.stringify(capture)).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);

          if (provenanceOf(capture) === "constructed") {
            // A constructed body has no vantage point to state. What it owes
            // the next reader instead is why it exists, and a record that it
            // is not standing in for a real response.
            expect(capture.why, `${capture.fixture} says nothing about why it exists`).toBeTruthy();
            expect(capture.url).toBeUndefined();
            expect(capture.full_response_sha256).toBeNull();
            expect(capture.full_response_bytes).toBeNull();
            continue;
          }

          expect(capture.captured_at_utc).toMatch(/^\d{4}-\d{2}-\d{2}T/);
          // Country only, for the same reason.
          expect(capture.egress_country).toMatch(/^[A-Z]{2}$/);
          expect(capture.user_agent).toBeTruthy();
        }
      });

      test("nothing constructed is filed under the captured boards", () => {
        // `boards/` and `jsonld/` are evidence: four issues take what they
        // hold as the premise for a repair. A constructed body among them
        // would read as one more measurement.
        if (board === "reporting") return;
        for (const capture of capturesOf(board)) {
          expect(provenanceOf(capture), `${board}/${capture.fixture}`).toBe("captured");
        }
      });

      test("a fixture claiming to be a whole response is one", () => {
        for (const capture of capturesOf(board)) {
          if (capture.full_response_sha256 === null) continue;
          if (capture.excerpt_bytes !== capture.full_response_bytes) continue;
          // Same length as the response it names, so it must be that response
          // byte for byte — the claim `remotive/robots.txt` got wrong.
          expect(capture.excerpt_sha256).toBe(capture.full_response_sha256);
        }
      });
    });
  }
});
