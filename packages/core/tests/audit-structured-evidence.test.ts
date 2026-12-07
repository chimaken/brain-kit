/**
 * Failing-first regression tests for:
 * - #5150: structured `AuditIssue.evidence` across core regex-parsed categories
 *   with a golden test matrix proving 100% byte-identical hygiene IDs before and
 *   after the change, and stability when `issue.message` prose is mutated.
 * - #5151 (Option A): stabilizing `duplicate-title` hygiene evidence to the
 *   normalized (trimmed) duplicate title so adding a third document with the
 *   same title keeps existing `duplicate-title` hygiene IDs unchanged.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { audit, auditWithModules, type AuditDoc } from "../src/lib/auditor";
import { openDatabase } from "../src/lib/db";
import { candidateFromAudit, hygieneId } from "../src/lib/hygiene";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { brainConfigSchema } from "../src/lib/config";
import type { LoadedModule } from "../src/lib/module-types";
import type { AuditIssue } from "../src/lib/types";

const NOW = new Date("2026-07-12T12:00:00Z");
const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const REPEATED_PARAGRAPH =
  "Odysseus records every island anchorage in the harbour ledger with bearings, water depth, wind shelter, and the name of the local harbour master so returning crews can moor safely after dusk without sounding the bay twice.";

function buildAllCategoryFixture() {
  const root = makeTempDir("odysseus-audit-evidence-");
  mkdirSync(join(root, "me/basics"), { recursive: true });
  mkdirSync(join(root, "context"), { recursive: true });
  mkdirSync(join(root, "notes"), { recursive: true });
  mkdirSync(join(root, "projects/voyage"), { recursive: true });

  const factsMd = [
    "---",
    "type: identity",
    "title: Canonical Facts",
    "created: 2026-01-01",
    "updated: 2026-07-10",
    "status: active",
    "relevance: primary",
    "facts:",
    "  ships: 12",
    "---",
    "",
    "Canonical fleet count: 12 ships.",
    "",
  ].join("\n");
  writeFileSync(join(root, "me/facts.md"), factsMd);

  const taxonomy = buildTaxonomy({
    user: brainConfigSchema.parse({
      taxonomy: {
        canonical: {
          currentFocus: "context/current-focus.md",
          facts: "me/facts.md",
        },
        canonicalPolicy: {
          currentFocus: { maxTokens: 50, reviewDays: 30 },
        },
        propagation: [
          { source: "me/facts.md", derivatives: "me/basics/*.md", severity: "warning" },
        ],
        facts: {
          ships: { source: "me/facts.md", patterns: ["Ships:\\s*(\\S+)"] },
        },
      },
    }),
  });

  const db = openDatabase(":memory:");
  const insert = (row: {
    path: string;
    title: string;
    type?: string;
    status?: string;
    updated?: string;
    next_review?: string | null;
    content?: string;
  }) => {
    db.run(
      `INSERT INTO documents
         (path, title, type, status, relevance, summary, created, updated, content, content_hash, asset_type, next_review, indexed_at)
       VALUES (?, ?, ?, ?, 'primary', NULL, '2026-01-01', ?, ?, ?, 'markdown', ?, '2026-07-12')`,
      [
        row.path,
        row.title,
        row.type ?? "note",
        row.status ?? "active",
        row.updated ?? "2026-07-01",
        row.content ?? "Plain note.",
        `h-${row.path}`,
        row.next_review ?? null,
      ],
    );
  };

  // Canonical facts source + derivative for propagation & fact-drift
  insert({
    path: "me/facts.md",
    title: "Canonical Facts",
    type: "identity",
    updated: "2026-07-10",
    content: "Canonical fleet count: 12 ships.",
  });
  insert({
    path: "me/basics/short-bio.md",
    title: "Short Bio",
    type: "identity",
    updated: "2026-05-01",
    content: "Ships: 9\nSee [[me/facts]].",
  });

  // Focus doc triggering budget, review-overdue, and past-date
  const focusContent = `- 2026-02-15 inspect the keel\n${"timber ".repeat(120)}`;
  writeFileSync(
    join(root, "context/current-focus.md"),
    `---\ntype: context\ntitle: Current Focus\nupdated: 2026-03-01\n---\n\n${focusContent}`,
  );
  insert({
    path: "context/current-focus.md",
    title: "Current Focus",
    type: "context",
    updated: "2026-03-01",
    content: focusContent,
  });

  // Index lag
  insert({
    path: "projects/voyage/_index.md",
    title: "Voyage Index",
    type: "project",
    updated: "2026-05-01",
    content: "[[projects/voyage/log]]",
  });
  insert({
    path: "projects/voyage/log.md",
    title: "Voyage Log",
    type: "project",
    updated: "2026-07-10",
    content: "[[projects/voyage/_index]]",
  });

  // Stale draft + todo + verify + broken-link
  insert({
    path: "notes/draft.md",
    title: "Old Draft",
    type: "note",
    status: "draft",
    updated: "2026-01-10",
    content: "[TODO: patch sail] [VERIFY: chart] [[missing-island]]",
  });
  const draftId = (
    db.prepare("SELECT id FROM documents WHERE path = 'notes/draft.md'").get() as { id: number }
  ).id;
  db.run("INSERT INTO links(source_id, target, target_id) VALUES (?, 'missing-island', NULL)", [
    draftId,
  ]);

  // Orphan (active note with no links)
  insert({
    path: "notes/lonely.md",
    title: "Lonely Note",
    type: "note",
    updated: "2026-07-05",
    content: "No wiki-links here.",
  });

  // Type mismatch (an identity typed doc under notes/, expected in me/)
  insert({
    path: "notes/misplaced.md",
    title: "Misplaced Identity",
    type: "identity",
    updated: "2026-07-01",
    content: "[[me/facts]]",
  });

  // Repeated text across 5 notes (also links to me/facts so they aren't extra orphans)
  for (let i = 1; i <= 5; i++) {
    insert({
      path: `notes/harbour-${i}.md`,
      title: `Harbour ${i}`,
      type: "note",
      updated: "2026-07-05",
      content: `${REPEATED_PARAGRAPH}\n\n[[me/facts]]`,
    });
  }

  // Tag noise (all singleton tags)
  db.run("INSERT INTO tags(id, name) VALUES (1, 'aegean'), (2, 'keel')");
  db.run("INSERT INTO document_tags(document_id, tag_id) VALUES (?, 1), (?, 2)", [
    draftId,
    draftId,
  ]);

  // Failing module for module-hygiene
  const failingModule = {
    key: "oracle",
    dir: "/",
    config: {},
    manifest: {
      name: "oracle",
      hygieneChecks: [
        () => {
          throw new Error("prophecy unavailable");
        },
      ],
    },
  } as unknown as LoadedModule;

  return { root, db, taxonomy, failingModule };
}

describe("AuditIssue structured evidence (#5150)", () => {
  test("every regex-parsed core category carries structured evidence, preserves byte-identical hygiene IDs, and resists message rewording", async () => {
    const { root, db, taxonomy, failingModule } = buildAllCategoryFixture();
    try {
      const issues = await auditWithModules(
        db,
        { taxonomy, root, modules: [failingModule] },
        { now: NOW },
      );
      const docs = new Map(
        (db.prepare("SELECT * FROM documents").all() as AuditDoc[]).map((d) => [d.path, d]),
      );

      // Pre-change golden hygiene IDs (computed from exact pre-change rules on this fixture).
      const snippet = `${REPEATED_PARAGRAPH.slice(0, 80)}…`;
      const expectedByCategory: Record<
        string,
        { path: string; expectedEvidence: string; expectsStructuredField: boolean }
      > = {
        "type-mismatch": {
          path: "notes/misplaced.md",
          expectedEvidence: "identity",
          expectsStructuredField: true,
        },
        budget: {
          path: "context/current-focus.md",
          expectedEvidence: "currentFocus",
          expectsStructuredField: true,
        },
        "past-date": {
          path: "context/current-focus.md",
          expectedEvidence: "2026-02-15: - 2026-02-15 inspect the keel",
          expectsStructuredField: true,
        },
        "fact-drift": {
          path: "me/basics/short-bio.md",
          expectedEvidence: "ships=9",
          expectsStructuredField: true,
        },
        "repeated-text": {
          path: "(corpus)",
          expectedEvidence: snippet,
          expectsStructuredField: true,
        },
        "module-hygiene": {
          path: "(module)",
          expectedEvidence: "oracle",
          expectsStructuredField: true,
        },
        "broken-link": {
          path: "notes/draft.md",
          expectedEvidence: "missing-island",
          expectsStructuredField: false,
        },
        staleness: {
          path: "context/current-focus.md",
          expectedEvidence: "context",
          expectsStructuredField: false,
        },
        propagation: {
          path: "me/basics/short-bio.md",
          expectedEvidence: "me/basics/short-bio.md",
          expectsStructuredField: false,
        },
        "index-lag": {
          path: "projects/voyage/_index.md",
          expectedEvidence: "projects/voyage/_index.md",
          expectsStructuredField: false,
        },
        "stale-draft": {
          path: "notes/draft.md",
          expectedEvidence: "notes/draft.md",
          expectsStructuredField: false,
        },
        "review-overdue": {
          path: "context/current-focus.md",
          expectedEvidence: "",
          expectsStructuredField: false,
        },
        "tag-noise": { path: "(corpus)", expectedEvidence: "", expectsStructuredField: false },
        todo: { path: "notes/draft.md", expectedEvidence: "", expectsStructuredField: false },
        verify: { path: "notes/draft.md", expectedEvidence: "", expectsStructuredField: false },
        orphan: {
          path: "notes/lonely.md",
          expectedEvidence: "notes/lonely.md",
          expectsStructuredField: false,
        },
      };

      for (const [category, spec] of Object.entries(expectedByCategory)) {
        const match = issues.find((i) => i.category === category && i.path === spec.path);
        expect(match, `expected ${category} on ${spec.path}`).toBeDefined();

        const expectedId = hygieneId(category, spec.path, spec.expectedEvidence);
        const actualCandidate = candidateFromAudit(match!, docs);
        const actualId = hygieneId(
          actualCandidate.category,
          actualCandidate.path,
          actualCandidate.evidence,
        );
        expect(actualId, `${category} must keep byte-identical hygiene ID`).toBe(expectedId);

        if (spec.expectsStructuredField) {
          expect(
            (match as AuditIssue & { evidence?: string }).evidence,
            `${category} must populate issue.evidence`,
          ).toBe(spec.expectedEvidence);
        }

        // Mutating English prose in `issue.message` must NOT alter the hygiene ID.
        const reworded: AuditIssue = {
          ...match!,
          message: "Completely different Odysseus phrasing without old regex cues",
        };
        const rewordedCandidate = candidateFromAudit(reworded, docs);
        const rewordedId = hygieneId(
          rewordedCandidate.category,
          rewordedCandidate.path,
          rewordedCandidate.evidence,
        );
        expect(rewordedId, `${category} ID must stay unchanged when message prose changes`).toBe(
          expectedId,
        );
      }
    } finally {
      db.close();
    }
  });
});

describe("duplicate-title stabilized evidence (#5151 Option A)", () => {
  test("adding a third document with the same title keeps existing duplicate-title hygiene IDs unchanged", () => {
    const taxonomy = buildTaxonomy({ user: brainConfigSchema.parse({ taxonomy: {} }) });
    const db = openDatabase(":memory:");
    const addDoc = (path: string, title: string) => {
      db.run(
        `INSERT INTO documents
           (path, title, type, status, relevance, summary, created, updated, content, content_hash, asset_type, next_review, indexed_at)
         VALUES (?, ?, 'note', 'active', 'primary', NULL, '2026-01-01', '2026-07-12', 'Log.', ?, 'markdown', NULL, '2026-07-12')`,
        [path, title, `h-${path}`],
      );
    };
    const duplicateIds = () => {
      const docs = new Map(
        (db.prepare("SELECT * FROM documents").all() as AuditDoc[]).map((d) => [d.path, d]),
      );
      const dupes = audit(db, taxonomy, { now: NOW }).filter(
        (i) => i.category === "duplicate-title",
      );
      return new Map(
        dupes.map((issue) => {
          const cand = candidateFromAudit(issue, docs);
          return [
            issue.path,
            {
              id: hygieneId(cand.category, cand.path, cand.evidence),
              issue,
              evidence: cand.evidence,
            },
          ];
        }),
      );
    };

    try {
      addDoc("notes/log-a.md", "Ithaca Harbour Log");
      addDoc("notes/log-b.md", "Ithaca Harbour Log");
      const withTwo = duplicateIds();
      expect(withTwo.size).toBe(2);
      expect(withTwo.get("notes/log-a.md")!.evidence).toBe("Ithaca Harbour Log");
      expect(
        (withTwo.get("notes/log-a.md")!.issue as AuditIssue & { evidence?: string }).evidence,
      ).toBe("Ithaca Harbour Log");

      // Add a third document with the same title (with surrounding spaces to test normalization).
      addDoc("notes/log-c.md", "  Ithaca Harbour Log  ");
      const withThree = duplicateIds();
      expect(withThree.size).toBe(3);

      // Existing documents keep their exact hygiene IDs even though `others.join(", ")` in `message` grew.
      expect(withThree.get("notes/log-a.md")!.id).toBe(withTwo.get("notes/log-a.md")!.id);
      expect(withThree.get("notes/log-b.md")!.id).toBe(withTwo.get("notes/log-b.md")!.id);
      expect(withThree.get("notes/log-c.md")!.evidence).toBe("Ithaca Harbour Log");
      expect(withThree.get("notes/log-c.md")!.id).toBe(
        hygieneId("duplicate-title", "notes/log-c.md", "Ithaca Harbour Log"),
      );
    } finally {
      db.close();
    }
  });
});
