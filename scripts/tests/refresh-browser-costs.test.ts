import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { refreshBrowserCosts } from "../refresh-browser-costs";
import type { API } from "../proof-api";
import { PROOF_SHARDS, shardNumbers } from "../proof-shards";

const sha = "a".repeat(40),
  parent = "b".repeat(40),
  tree = "c".repeat(40);
const image = "mcr.microsoft.com/playwright:v1.63.0-noble";
const stamp = "2026-07-12T00:00:00Z ";
function fixture(domain: "browser" | "layout" = "layout") {
  const project = domain === "layout" ? "ui-react-layout" : "visual";
  const count = PROOF_SHARDS[domain];
  const logs = shardNumbers(domain).map((shard) =>
    [
      `${stamp}[command]/usr/bin/git log -1 --format=%H`,
      `${stamp}${sha}`,
      `${stamp}Status: Downloaded newer image for ${image}`,
      `${stamp}Measured browser shard ${shard}/${count}: 1/${count} specs; 0 recorded weights, ${count} positive defaults`,
      `${stamp}✓ ${project} (chromium) ../ui-react/tests/browser/odysseus-${shard}.layout.tsx (1 test) ${shard * 1000}ms`,
      `${stamp}Test Files 1 passed (1)`,
    ].join("\n"),
  );
  const run = {
    id: 42,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    event: "push",
    path: ".github/workflows/ci.yml",
    head_sha: sha,
    repository: { full_name: "schlessera/brain-kit" },
  };
  const jobs = shardNumbers(domain).map((shard) => ({
    id: shard,
    run_id: 42,
    head_sha: sha,
    name: `${domain} (${shard})`,
    status: "completed",
    conclusion: "success",
    steps: [{ name: `Complete ${domain} proof`, status: "completed", conclusion: "success" }],
  }));
  const commit = { sha, tree: { sha: tree }, parents: [{ sha: parent }] };
  const source = {
    encoding: "base64",
    content: Buffer.from(`const IMAGE = "${image}";`).toString("base64"),
  };
  const page = { total_count: jobs.length, jobs };
  const api: API = {
    async json(path) {
      if (path === "actions/runs/42/attempts/1") return run;
      if (path === "actions/runs/42/attempts/1/jobs?per_page=100") return page;
      if (path === `git/commits/${sha}`) return commit;
      if (path === `contents/scripts/visual.mjs?ref=${sha}`) return source;
      if (path === `contents/packages/ui-kit/package.json?ref=${sha}`)
        return {
          encoding: "base64",
          content: Buffer.from(
            JSON.stringify({ devDependencies: { playwright: "1.63.0" } }),
          ).toString("base64"),
        };
      throw Error(`Unexpected evidence request: ${path}`);
    },
    async log(job) {
      return logs[job - 1]!;
    },
  };
  const previous = {
    measurement: { run: 12, jobs: [3, 4] },
    seconds: { "visual::packages/ui-kit/tests/visual/odysseus.visual.tsx": 5 },
  };
  return {
    run,
    jobs,
    page,
    logs,
    commit,
    source,
    previous,
    refresh: () => refreshBrowserCosts(domain, 42, 1, previous, image, api),
    api,
  };
}

test("attributed layout refresh preserves browser costs and provenance, then browser refresh preserves layout", async () => {
  const f = fixture();
  const layout = await f.refresh();
  expect(layout.seconds).toEqual({
    ...f.previous.seconds,
    ...Object.fromEntries(
      shardNumbers("layout").map((shard) => [
        `ui-react-layout::packages/ui-react/tests/browser/odysseus-${shard}.layout.tsx`,
        shard,
      ]),
    ),
  });
  expect(layout.measurements?.browser).toEqual(f.previous.measurement);
  expect(layout.measurements?.layout).toMatchObject({
    run: 42,
    attempt: 1,
    jobs: shardNumbers("layout"),
    checkout: sha,
    tree,
    parents: [parent],
    image,
  });
  const browser = fixture("browser");
  const refreshed = await refreshBrowserCosts("browser", 42, 1, layout, image, browser.api);
  expect(
    refreshed.seconds["ui-react-layout::packages/ui-react/tests/browser/odysseus-1.layout.tsx"],
  ).toBe(1);
  expect(refreshed.measurements?.layout).toEqual(layout.measurements?.layout);
  expect(
    refreshed.seconds["visual::packages/ui-kit/tests/visual/odysseus.visual.tsx"],
  ).toBeUndefined();
  // Browser measurements come from every configured shard, not a fixed pair (#2414).
  expect(refreshed.measurements?.browser).toMatchObject({ jobs: shardNumbers("browser") });
  expect(Object.keys(refreshed.seconds).filter((key) => key.startsWith("visual::"))).toHaveLength(
    PROOF_SHARDS.browser,
  );
});

test("cancelled layout job cannot supply admitted measurements despite passing file logs", async () => {
  const f = fixture();
  f.jobs[1]!.conclusion = "cancelled";
  await expect(f.refresh()).rejects.toThrow("successful domain jobs");
});

for (const [name, corrupt] of [
  [
    "wrong run",
    (f: ReturnType<typeof fixture>) => {
      f.run.id = 41;
    },
  ],
  [
    "wrong attempt",
    (f) => {
      f.run.run_attempt = 2;
    },
  ],
  [
    "failed run",
    (f) => {
      f.run.conclusion = "failure";
    },
  ],
  [
    "unfinished run",
    (f) => {
      f.run.status = "in_progress";
    },
  ],
  [
    "incomplete job page",
    (f) => {
      f.page.total_count = PROOF_SHARDS.layout + 1;
    },
  ],
  [
    "wrong job run",
    (f) => {
      f.jobs[0]!.run_id = 43;
    },
  ],
  [
    "wrong job head",
    (f) => {
      f.jobs[0]!.head_sha = parent;
    },
  ],
  [
    "missing shard",
    (f) => {
      f.jobs[1]!.name = "browser (2)";
    },
  ],
  [
    "duplicate job",
    (f) => {
      f.jobs[1]!.id = 1;
    },
  ],
  [
    "skipped execution",
    (f) => {
      f.jobs[0]!.steps[0]!.conclusion = "skipped";
    },
  ],
  [
    "different checkout",
    (f) => {
      f.logs[1] = f.logs[1]!.replace(sha, parent);
    },
  ],
  [
    "wrong tree",
    (f) => {
      f.commit.tree.sha = "invalid";
    },
  ],
  [
    "wrong commit",
    (f) => {
      f.commit.sha = parent;
    },
  ],
  [
    "wrong source image",
    (f) => {
      f.source.content = Buffer.from('const IMAGE = "other";').toString("base64");
    },
  ],
  [
    "wrong logged image",
    (f) => {
      f.logs[1] = f.logs[1]!.replace(image, "other");
    },
  ],
  [
    "missing summary",
    (f) => {
      f.logs[1] = f.logs[1]!.replace("Test Files 1 passed (1)", "unfinished");
    },
  ],
  [
    "missing timing",
    (f) => {
      f.logs[1] = f.logs[1]!.replace("✓", "x");
    },
  ],
  [
    "wrong domain",
    (f) => {
      f.logs[1] = f.logs[1]!.replace("✓ ui-react-layout", "✓ visual");
    },
  ],
  [
    "duplicate spec",
    (f) => {
      f.logs[1] = f.logs[1]!.replace("odysseus-2", "odysseus-1");
    },
  ],
  [
    "wrong shard",
    (f) => {
      f.logs[1] = f.logs[1]!.replace(
        `shard 2/${PROOF_SHARDS.layout}`,
        `shard 1/${PROOF_SHARDS.layout}`,
      );
    },
  ],
  [
    "incomplete inventory",
    (f) => {
      f.logs[1] = f.logs[1]!.replace(
        `1/${PROOF_SHARDS.layout} specs`,
        `1/${PROOF_SHARDS.layout + 1} specs`,
      );
    },
  ],
] satisfies [string, (f: ReturnType<typeof fixture>) => void][])
  test(`refresh refuses ${name} attribution`, async () => {
    const f = fixture();
    corrupt(f);
    await expect(f.refresh()).rejects.toThrow();
  });

test("PR measurements must bind the immutable merge parent to the run head", async () => {
  const f = fixture();
  f.run.event = "pull_request";
  await expect(f.refresh()).rejects.toThrow("parent attribution");
  f.commit.parents.push({ sha });
  expect(
    (await f.refresh()).seconds[
      "ui-react-layout::packages/ui-react/tests/browser/odysseus-1.layout.tsx"
    ],
  ).toBe(1);
});

test("separate endurance proof never becomes a browser timing weight", async () => {
  const f = fixture("browser");
  f.logs[0] = f.logs[0]!.replace("✓ visual", "✓ ui-react-endurance");
  await expect(f.refresh()).rejects.toThrow("Wrong domain");
});

const canonicalImage =
  "mcr.microsoft.com/playwright@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27";
function canonicalFixture() {
  const f = fixture(),
    requests: string[] = [],
    root = resolve(import.meta.dir, "../..");
  f.source.content = Buffer.from(
    readFileSync(resolve(root, "scripts/visual.mjs"), "utf8"),
  ).toString("base64");
  const producer = {
    encoding: "base64",
    content: Buffer.from(
      readFileSync(resolve(root, "scripts/diagram-export-producer.mjs"), "utf8"),
    ).toString("base64"),
  };
  for (let index = 0; index < f.logs.length; index++)
    f.logs[index] = f.logs[index]!.replace(image, canonicalImage);
  f.run.event = "pull_request";
  f.run.head_sha = parent;
  f.commit.parents = [{ sha: tree }, { sha: parent }];
  for (const job of f.jobs) job.head_sha = parent;
  const api: API = {
    json: async (path) => {
      requests.push(path);
      if (
        [sha, parent].some(
          (ref) => path === `contents/scripts/diagram-export-producer.mjs?ref=${ref}`,
        )
      )
        return producer;
      return f.api.json(path);
    },
    log: f.api.log,
  };
  return {
    ...f,
    producer,
    requests,
    api,
    refresh: () => refreshBrowserCosts("layout", 42, 1, f.previous, canonicalImage, api),
  };
}

test("canonical current-source measurement reads runner producer and manifest from one immutable checkout", async () => {
  const f = canonicalFixture(),
    result = await f.refresh();
  expect(result.measurements?.layout).toMatchObject({ image: canonicalImage, checkout: sha, tree });
  expect(f.requests.filter((path) => path.startsWith("contents/"))).toEqual([
    `contents/scripts/visual.mjs?ref=${sha}`,
    `contents/scripts/diagram-export-producer.mjs?ref=${sha}`,
    `contents/packages/ui-kit/package.json?ref=${sha}`,
  ]);
});
test("historical producer disagreement cannot be replaced by the current checkout pin", async () => {
  const f = canonicalFixture();
  f.producer.content = Buffer.from(
    Buffer.from(f.producer.content, "base64")
      .toString()
      .replace(canonicalImage, canonicalImage.replace("eff16", "aff16")),
  ).toString("base64");
  await expect(f.refresh()).rejects.toThrow("does not declare the measured image");
});
test("historical source manifest and declared version must agree", async () => {
  const f = canonicalFixture();
  f.producer.content = Buffer.from(
    Buffer.from(f.producer.content, "base64").toString().replace("v1.63.0-noble", "v1.62.0-noble"),
  ).toString("base64");
  await expect(f.refresh()).rejects.toThrow("Playwright version differs");
});
