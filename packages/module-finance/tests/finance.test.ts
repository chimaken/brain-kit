import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { buildTaxonomy } from "@schlessera/brain/module";
import { readGeneratedRegion } from "../../core/src/lib/generated-regions.js";
import type { LoadedModule } from "@schlessera/brain";

import manifest, { configSchema } from "../src/module";
import {
  buildPortfolio,
  checkSync,
  computeClient,
  loadLedgers,
  renderLedgerTables,
  syncFiles,
  type FinanceOptions,
} from "../src/finance";

const PKG_DIR = resolve(import.meta.dir, "..");

const OPTS: FinanceOptions = {
  root: resolve(import.meta.dir, "fixtures"),
  clientsDir: "clients",
  feeTolerance: 30,
  defaultCurrency: "USD",
  defaultTermsDays: 30,
};

const AS_OF = "2026-02-01"; // before every fixture invoice's due date

function reportFor(slug: string) {
  const pf = buildPortfolio(OPTS, slug, AS_OF);
  const c = pf.clients.find((x) => x.slug === slug);
  if (!c) throw new Error(`no report for ${slug}`);
  return c;
}

describe("ledger computation", () => {
  test("loads all fixture ledgers", () => {
    const ledgers = loadLedgers(OPTS);
    expect(ledgers.map((l) => l.slug).sort()).toEqual([
      "ithaca-fleet",
      "ithaca-shipwrights",
      "phaeacian-fleet",
    ]);
  });

  test("partial payment leaves the invoice partial with the right open balance", () => {
    const c = reportFor("ithaca-fleet");
    const inv01 = c.invoices.find((i) => i.number === "2026-ithaca-fleet-01")!;
    const inv02 = c.invoices.find((i) => i.number === "2026-ithaca-fleet-02")!;
    expect(inv01.status).toBe("paid");
    expect(inv01.open).toBe(0);
    expect(inv02.status).toBe("partial");
    expect(inv02.paid).toBe(1000);
    expect(inv02.open).toBe(1000);
    expect(c.open).toBe(1000);
  });

  test("a shortfall within fee tolerance settles the invoice as paid", () => {
    const c = reportFor("phaeacian-fleet");
    const inv = c.invoices[0];
    expect(inv.paid).toBe(975);
    expect(inv.open).toBe(0);
    expect(inv.status).toBe("paid");
    expect(c.open).toBe(0);
  });

  test("a shortfall above fee tolerance stays open", () => {
    const ledger = loadLedgers(OPTS, "phaeacian-fleet")[0];
    const strict = computeClient(ledger, 10, AS_OF); // tolerance below the 25 shortfall
    expect(strict.invoices[0].open).toBe(25);
    expect(strict.invoices[0].status).toBe("partial");
  });

  test("a written_off invoice carries the written_off status", () => {
    const c = reportFor("ithaca-shipwrights");
    expect(c.invoices[0].status).toBe("written_off");
  });
});

describe("module manifest", () => {
  test("configSchema fills defaults", () => {
    expect(configSchema.parse({})).toEqual({
      clientsDir: "clients",
      feeTolerance: 30,
      currency: "USD",
      termsDays: 30,
    });
  });

  test("configSchema accepts the documented config block", () => {
    // The README's block names two keys; the parsed config keeps them and fills the rest.
    expect(configSchema.parse({ clientsDir: "clients", feeTolerance: 30 })).toEqual({
      clientsDir: "clients",
      feeTolerance: 30,
      currency: "USD",
      termsDays: 30,
    });
  });

  test("taxonomy roundtrip: dirForType/typeForPath are inverse for finance", () => {
    const cfg = configSchema.parse({});
    const loaded: LoadedModule = {
      key: "@schlessera/brain-module-finance",
      manifest: { name: manifest.name, ...manifest.setup(cfg) },
      dir: PKG_DIR,
      config: cfg,
    };
    const tax = buildTaxonomy({ modules: [loaded] });
    const dir = tax.dirForType("finance");
    expect(dir).toBe("clients");
    expect(tax.typeForPath(`${dir}/x.md`)).toBe("finance");
  });

  test("setup shapes the finance dir from clientsDir", () => {
    const custom = manifest.setup(configSchema.parse({ clientsDir: "accounts" }));
    expect(custom.taxonomy?.types?.finance?.dir).toBe("accounts");
  });
});

describe("the generated region (#403)", () => {
  const LEGACY_BEGIN = "<!-- BEGIN GENERATED — do not edit by hand; run `brain finance sync` -->";
  const LEGACY_END = "<!-- END GENERATED -->";

  function copyFixtures(): string {
    const root = mkdtempSync(join(tmpdir(), "finance-region-"));
    cpSync(resolve(import.meta.dir, "fixtures"), root, { recursive: true });
    return root;
  }

  test("a ledger carrying the old markers is rewritten to core's region, with today's tables", () => {
    const root = copyFixtures();
    try {
      const path = join(root, "clients/ithaca-fleet/ledger.md");
      const prose = "Hand-written notes that must survive.";
      writeFileSync(
        path,
        `${readFileSync(path, "utf8").trimEnd()}\n\n${prose}\n\n${LEGACY_BEGIN}\n\nold table\n\n${LEGACY_END}\n\nClosing words.\n`,
      );
      const opts = { ...OPTS, root };

      const { files } = syncFiles(opts, AS_OF);
      expect(files).toContain("clients/ithaca-fleet/ledger.md");
      const body = readFileSync(path, "utf8");
      expect(body).not.toContain("BEGIN GENERATED");
      expect(body).not.toContain("old table");
      expect(body).toContain(`${prose}\n\n<!-- brain:generated:finance -->`);
      expect(body).toContain("<!-- /brain:generated:finance -->\n\nClosing words.\n");

      const ledger = loadLedgers(opts, "ithaca-fleet")[0];
      const expected = renderLedgerTables(
        computeClient(ledger, opts.feeTolerance, AS_OF),
        ledger.payments,
      );
      expect(expected.length).toBeGreaterThan(0);
      expect(readGeneratedRegion(body, "finance")).toBe(expected);

      // A second sync writes nothing: the file keeps its inode and its (aged) mtime.
      utimesSync(path, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
      const before = statSync(path);
      expect(syncFiles(opts, AS_OF).files).toEqual([]);
      const after = statSync(path);
      expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({
        ino: before.ino,
        mtimeMs: before.mtimeMs,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("frontmatter text that looks like a marker, a pipe or a line break stays inside its cell, on the ledger and the dashboard", () => {
    const root = copyFixtures();
    try {
      const ledger = join(root, "clients/ithaca-fleet/ledger.md");
      const CLOSE = "<!-- /brain:generated:finance -->";
      writeFileSync(
        ledger,
        readFileSync(ledger, "utf8")
          .replace("display_name: Ithaca Fleet", `display_name: "Ithaca | Fleet\\n${CLOSE}"`)
          .replace("client: ithaca-fleet", `client: "ithaca-fleet\\n${CLOSE}\\n(x)"`)
          .replace("number: 2026-ithaca-fleet-01", 'number: "2026-ithaca|01"')
          .replace("invoice: 2026-ithaca-fleet-01", 'invoice: "2026-ithaca|01"')
          .replace("method: wire", `method: "wire\\n${CLOSE}\\nrest"`),
      );
      const dashboard = join(root, "clients/_index.md");
      writeFileSync(
        dashboard,
        "---\ntype: index\ntitle: Clients\nupdated: 2026-01-01\n---\n\n# Clients\n",
      );
      const opts = { ...OPTS, root };

      expect(syncFiles(opts, AS_OF).files.sort()).toContain("clients/ithaca-fleet/ledger.md");
      for (const path of [ledger, dashboard]) {
        const text = readFileSync(path, "utf8");
        const markerLines = text
          .split("\n")
          .filter(
            (line) => line.trim().startsWith("<!--") && line.includes("brain:generated:finance"),
          );
        expect({ path, markerLines }).toEqual({
          path,
          markerLines: ["<!-- brain:generated:finance -->", CLOSE],
        });
        const region = readGeneratedRegion(text, "finance")!;
        // Every table row is still one line with its own cells.
        const rows = region.split("\n").filter((line) => line.startsWith("|"));
        expect(rows.length).toBeGreaterThan(0);
        expect({ path, unclosedRows: rows.filter((row) => !row.endsWith("|")) }).toEqual({
          path,
          unclosedRows: [],
        });
      }
      expect(readGeneratedRegion(readFileSync(ledger, "utf8"), "finance")).toContain(
        "wire &lt;!-- /brain:generated:finance --> rest",
      );
      expect(readGeneratedRegion(readFileSync(ledger, "utf8"), "finance")).toContain(
        "| 2026-ithaca\\|01 |",
      );
      expect(readGeneratedRegion(readFileSync(dashboard, "utf8"), "finance")).toContain(
        "Ithaca \\| Fleet &lt;!--",
      );
      // The client directory is a link destination: percent-encoded, not escaped.
      expect(readGeneratedRegion(readFileSync(dashboard, "utf8"), "finance")).toContain(
        "](ithaca-fleet%0A%3C!--%20%2Fbrain%3Agenerated%3Afinance%20--%3E%0A(x)/)",
      );
      // A second sync reads its own output back and writes nothing.
      expect(syncFiles(opts, AS_OF).files).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sync and its hygiene check share one plan (#4718)", () => {
  /** Fixtures synced once, then one ledger's and the dashboard's regions made stale. */
  function staleCopy(): string {
    const root = mkdtempSync(join(tmpdir(), "finance-plan-"));
    cpSync(resolve(import.meta.dir, "fixtures"), root, { recursive: true });
    writeFileSync(
      join(root, "clients/_index.md"),
      "---\ntitle: Clients\ntype: index\n---\n\n# Clients\n",
    );
    syncFiles({ ...OPTS, root }, AS_OF);
    for (const path of ["clients/ithaca-shipwrights/ledger.md", "clients/_index.md"]) {
      const file = join(root, path);
      const source = readFileSync(file, "utf8");
      const stale = source.replace(
        /(<!-- brain:generated:[a-z-]+ -->)[\s\S]*?(<!-- \/brain:generated:)/,
        "$1\nstale\n$2",
      );
      expect(stale).not.toBe(source);
      writeFileSync(file, stale);
    }
    return root;
  }

  test("checkSync lists exactly what syncFiles writes, and nothing after it", () => {
    const expected = ["clients/ithaca-shipwrights/ledger.md", "clients/_index.md"];
    const checked = staleCopy(),
      synced = staleCopy();
    try {
      expect(checkSync({ ...OPTS, root: checked }, AS_OF)).toEqual(expected);
      expect(syncFiles({ ...OPTS, root: synced }, AS_OF).files).toEqual(expected);
      expect(checkSync({ ...OPTS, root: synced }, AS_OF)).toEqual([]);
    } finally {
      rmSync(checked, { recursive: true, force: true });
      rmSync(synced, { recursive: true, force: true });
    }
  });
});
