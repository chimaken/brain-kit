/** Repository-only check selection. Product CLI/MCP contracts are unaffected. */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  lstatSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import {
  closureSelects,
  discoverBrowserClosures,
  listBrowserSpecs,
  startBrowserSpecListing,
  type BrowserClosures,
} from "./browser-input-closure";
import { addUnitImportConsumers, type UnitImportGraph } from "./unit-test-consumers";
import { RED_MAIN_REF, redMainFile } from "./red-main/red-main-store";
import {
  includeRedSet,
  isPostMerge,
  type Category,
  type IncludedRedSet,
  type RedMainRecord,
} from "./red-main/red-main";
import { unitPartitions } from "./proof-shards";
import { planPartitions } from "./determinism-plan";
import {
  expandSpecs,
  isRepeatedSpec,
  planBrowserPartitions,
  type SpecPair,
} from "./browser-determinism-plan";
import { git } from "./lib/git";
import { TOOLING_ROOT } from "./test-shards";

/** The planner's git reads; a failure names what could not be determined. */
const PLAN_GIT = { error: "Cannot determine changed files: " } as const;

export interface Workspace {
  dir: string;
  name: string;
  dependencies: string[];
  files: string[];
}

// Focused local feedback and cheap CI use this inventory. Complete affected
// suites discover every test in hosted proof; this list is not a proof allowlist.
// These suites exercise contracts, data integrity and permission boundaries
// without real browsers, installed model runtimes or real-time deadline waits.
export const FAST_TESTS: Readonly<Record<string, readonly string[]>> = {
  tooling: [
    "scripts/tests/ci-plan.test.ts",
    "scripts/tests/ci-runner.test.ts",
    "scripts/tests/browser-input-closure.test.ts",
    "scripts/tests/diagram-export-source.test.ts", // 0.3s tracked native-producer source controls.
    "scripts/tests/diagram-export-installation.test.ts", // 0.03s finite installed input controls.
    "scripts/tests/local-checks.test.ts",
    "scripts/tests/hosted-proof.test.ts",
    "scripts/tests/browser-shards.test.ts",
    "scripts/tests/candidate-proof.test.ts",
    "scripts/tests/proof-inventory.test.ts",
    "scripts/tests/measurement-fixture-lifetime.test.ts", // 0.13s owner/exit regression (#1330).
    "scripts/tests/ci-workflows.test.ts",
    "scripts/tests/heavy-feedback.test.ts",
    "tests/release-manifest.test.ts",
    "scripts/tests/ci-pack.test.ts",
    "tests/lockfile.test.ts",
    "tests/changeset-gate.test.ts",
    "tests/contract-gate.test.ts",
    "tests/decision-citations.test.ts",
    "tests/dependency-edges.test.ts",
    "scripts/tests/frontmatter-parse-gate.test.ts",
  ],
  contract: [
    "tests/api-surface.test.ts",
    "tests/dependency-edges.test.ts",
    "tests/decision-citations.test.ts",
  ],
  common: ["packages/common/tests/frontmatter-parse.test.ts"],
  core: [
    "packages/core/tests/frontmatter-parse.test.ts",
    "packages/core/tests/frontmatter.test.ts",
    "packages/core/tests/indexer-reliability.test.ts",
    "packages/core/tests/eval-corpus.test.ts",
    "packages/core/tests/cli-contract.test.ts",
    "packages/core/tests/google-writes-contract.test.ts",
  ],
  "ui-sdk": [
    "packages/ui-sdk/tests/schemas.test.ts",
    "packages/ui-sdk/tests/tool-contracts.test.ts",
    "packages/ui-sdk/tests/permission-gate.test.ts",
    "packages/ui-sdk/tests/inbox-schemas.test.ts",
  ],
  "ui-server": [
    "packages/ui-server/tests/auth.test.ts",
    "packages/ui-server/tests/http-principal-boundaries.test.ts",
    "packages/ui-server/tests/session-cookie.test.ts",
  ],
  "ui-backend-claude": [
    "packages/ui-backend-claude/tests/characterization-permissions.test.ts",
    "packages/ui-backend-claude/tests/measured-runtime.test.ts",
  ],
  "ui-backend-pi": ["packages/ui-backend-pi/tests/tools-permission.test.ts"],
  "ui-react": [
    "packages/ui-react/tests/session-demux.test.ts",
    "packages/ui-react/tests/root-isolation.test.ts",
    "packages/ui-react/tests/follow-up-queue.test.ts",
    "packages/ui-react/tests/frontmatter.test.ts",
  ],
  "render-template": ["packages/render-template/tests/link-policy.test.ts"],
  "module-images": ["packages/module-images/tests/routing.test.ts"],
  "module-video": ["packages/module-video/tests/module.test.ts"],
  "module-speaking": ["packages/module-speaking/tests/module.test.ts"],
  "module-jobs": ["packages/module-jobs/tests/jobs-dedup.test.ts"],
  "module-travel": ["packages/module-travel/tests/foundation.test.ts"],
  "compute-boat": [
    "packages/compute-boat/tests/credential-free.test.ts",
    "packages/compute-boat/tests/secrets.test.ts",
  ],
};

/** File reads and directory inventories that imports cannot express. Additive
 * to fast groups and consumer discovery; never a replacement for hosted proof.
 * Keep the input scopes beside their invariant, including non-Markdown inputs.
 */
export const FILE_INPUT_TESTS: Readonly<Record<string, readonly RegExp[]>> = {
  // Links, path kinds and short citations can resolve to arbitrary repo targets.
  // New/deleted targets anywhere can break a doc without changing its Markdown.
  "tests/docs-paths.test.ts": [/.+/],
  "tests/decision-citations.test.ts": [/.+/],
  "tests/public-docs.test.ts": [/\.(?:md|ya?ml|tsx?)$/],
  "tests/seam-list.test.ts": [
    /^docs\/(?:extending\/README\.md|integration-contract\/package-api\.md)$/,
    /^packages\/[^/]+\/(?:src\/|package\.json$)/,
    /^tsconfig(?:\/[a-z-]+|.*)\.json$/,
  ],
  "tests/env-parity.test.ts": [
    /^packages\/[^/]+\/(?:README\.md$|package\.json$|src\/)/,
    /^api-report\//,
    /^scripts\/(?:env-docs|check-env-access)\.ts$/,
  ],
  "tests/release-manifest.test.ts": [
    /^(?:README|ROADMAP|CONTRIBUTING)\.md$/,
    /^\.agents\/skills\/release\//,
    /^\.changeset\//,
    /^packages\//,
    /^template\//,
    /^scripts\//,
    /^\.github\/workflows\//,
    /^package\.json$/,
  ],
  "tests/changeset-gate.test.ts": [/^\.changeset\//],
  "tests/test-wait-review-partition.test.ts": [/^docs\/process\/evidence\//],
  "tests/feature-capture-catalogue.test.ts": [/^docs\/process\/feature-captures\.md$/],
  "tests/brain-db-contract.test.ts": [/^docs\/integration-contract\/frontmatter\.md$/],
  "tests/shipped-skills-lint.test.ts": [/^packages\/[^/]+\/skills\//],
  "tests/manual-only-skills.test.ts": [/^packages\/[^/]+\/skills\//],
  "tests/module-public-imports.test.ts": [/^packages\/module-[^/]+\//],
  "tests/bin-modes.test.ts": [/^packages\/[^/]+\/package\.json$/],
  // Build and check configs mirror the manifests; core's source holds the one exempt edge.
  "tests/build-references.test.ts": [
    /^packages\/[^/]+\/(?:package|tsconfig\.build|tsconfig\.check)\.json$/,
    /^(?:tsconfig\.(?:build|check)|tsconfig\/[a-z-]+)\.json$/,
    /^packages\/core\/src\//,
    /^scripts\/typecheck\.ts$/,
  ],
  // The typecheck's projects must cover every tracked source file.
  "tests/typecheck-coverage.test.ts": [
    /^packages\/[^/]+\/tsconfig\.(?:build|check)\.json$/,
    /^(?:tsconfig(?:\.check)?|tsconfig\/[a-z-]+)\.json$/,
    /^scripts\/typecheck\.ts$/,
  ],
  "tests/first-party-failure-classes.test.ts": [/^packages\/[^/]+\/src\//],
  "tests/check-sqlite-prepare.test.ts": [/^packages\/ui-server\/src\//],
  "tests/runtime-build-selection.test.ts": [/^packages\/ui-react\/tests\//],
  "packages/core/tests/skills-shipped-lint.test.ts": [/^packages\/core\/skills\//],
  "packages/core/tests/skills-installation.test.ts": [/^packages\/core\/skills\//],
  "packages/core/tests/skills-index-emitters.test.ts": [/^packages\/core\/CONTRACT\.md$/],
  "packages/core/tests/cli-onboarding.test.ts": [/^packages\/core\/skills\/brain-init\//],
  "packages/core/tests/hygiene.test.ts": [/^packages\/core\/skills\/content-hygiene\//],
  "packages/module-jobs/tests/module.test.ts": [/^packages\/module-jobs\/skills\//],
  "packages/module-jobs/tests/skill-paths.test.ts": [/^packages\/module-jobs\/skills\//],
  "packages/module-jobs/tests/pipeline.test.ts": [/^packages\/module-jobs\/skills\//],
  "packages/module-speaking/tests/module.test.ts": [/^packages\/module-speaking\/skills\//],
  "packages/module-images/tests/module.test.ts": [/^packages\/module-images\/skills\//],
  "packages/module-video/tests/module.test.ts": [
    /^packages\/(?:module-video\/skills\/|core\/skills\/share\/)/,
  ],
  "packages/module-diagrams/tests/module.test.ts": [
    /^docs\/modules\.md$/,
    /^packages\/module-diagrams\/(?:UPSTREAM\.md|upstream\.json)$/,
  ],
  "packages/module-diagrams/tests/skill.test.ts": [/^packages\/module-diagrams\/skills\//],
  "packages/module-diagrams/tests/spec.test.ts": [
    /^docs\/integration-contract\/diagram-spec-v1\.schema\.json$/,
  ],
  "packages/ui-sdk/tests/share-target.test.ts": [/^docs\/integration-contract\/package-api\.md$/],
  "packages/ui-backend-claude/tests/voice-posture.test.ts": [
    /^docs\/decisions\/voice-permission\.md$/,
  ],
  // Workflows still trigger global proof; these additional local invariants
  // record their actual file reads rather than narrowing workflow ownership.
  "scripts/tests/ci-workflows.test.ts": [/^\.github\/workflows\//],
  "tests/lockfile.test.ts": [
    /^\.github\/workflows\/ci\.yml$/,
    /^bun\.lock$/,
    /^packages\/[^/]+\/package\.json$/,
  ],
  "scripts/tests/candidate-admission.test.ts": [/^\.github\/workflows\/ci\.yml$/],
  "scripts/tests/integration-proof.test.ts": [/^\.github\/workflows\/ci\.yml$/],
  "scripts/tests/project-sync-main.test.ts": [/^\.github\/workflows\/project-sync\.yml$/],
  "scripts/tests/ci-timings.test.ts": [/^\.github\/workflows\/ci-timings\.yml$/],
};

export interface CheckPlan {
  changed: string[];
  affected: string[];
  global: boolean;
  /** Why a plan expanded globally when a named rule triggered it (e.g. "root change", #4670). */
  reason?: string;
  cadence?: ProofCadence;
  typecheck: boolean;
  tests: string[];
  pack: boolean;
  /** Independent-test and unit-import consumer plans execute this exact discovered inventory. */
  unitTests?: string[];
  // Complete proof categories, shared by hosted CI and opt-in full local checks.
  local: {
    fullTests: boolean;
    browser: boolean;
    layout: boolean;
    captures: boolean;
    runtime: boolean;
    endurance: boolean;
  };
  /** Main pushes also prove the open red-main record's failures (#2942). */
  redMain?: IncludedRedSet;
  /** Bun test files a pull request adds or modifies; each repeats under CPU load before merge (#4109). */
  determinism?: string[];
  /**
   * The project/file pairs of the Vitest browser, layout and story specs a pull request adds or
   * modifies; each repeats under CPU load in the pinned container before merge (#4163).
   */
  browserDeterminism?: SpecPair[];
}

export function workspaces(root: string): Workspace[] {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")),
    )
    .map((entry) => {
      const manifest = JSON.parse(
        readFileSync(join(root, "packages", entry.name, "package.json"), "utf8"),
      );
      return {
        dir: entry.name,
        name: manifest.name,
        dependencies: Object.keys({
          ...manifest.dependencies,
          ...manifest.devDependencies,
          ...manifest.peerDependencies,
          ...manifest.optionalDependencies,
        }),
        files: manifest.files ?? [],
      };
    });
}

/** Reverse dependency closure includes peers, optional deps and test/dev deps. */
export function affectedWorkspaces(
  changed: readonly string[],
  packages: readonly Workspace[],
): string[] {
  const selected = new Set(changed);
  let expanded = true;
  while (expanded) {
    expanded = false;
    const names = new Set(packages.filter((p) => selected.has(p.dir)).map((p) => p.name));
    for (const pkg of packages) {
      if (!selected.has(pkg.dir) && pkg.dependencies.some((name) => names.has(name))) {
        selected.add(pkg.dir);
        expanded = true;
      }
    }
  }
  return [...selected].sort();
}

/** How a plan reads file content. Tests inject a counting reader. */
export interface TreeReader {
  readFile(path: string): Buffer;
  readlink(path: string): string;
  decode(bytes: Buffer): string;
}
const fileReader: TreeReader = {
  readFile: (path) => readFileSync(path),
  readlink: (path) => readlinkSync(path),
  decode: (bytes) => bytes.toString("utf8"),
};

/** One plan's view of the tree: one listing, and each file's content read at most
 * once and only when asked for. A file that contains a NUL byte keeps its bytes
 * and is never decoded; a symlink's content is its target text.
 */
export class TreeView {
  #tracked?: string[];
  #listed?: string[];
  readonly #contents = new Map<string, string | Buffer>();
  constructor(
    readonly root: string,
    readonly reader: TreeReader = fileReader,
  ) {}
  tracked(): readonly string[] {
    return (this.#tracked ??= git(this.root, ["ls-files", "-z"], PLAN_GIT)
      .split("\0")
      .filter(Boolean));
  }
  /** Tracked files, then untracked files that are not ignored, once each. */
  listed(): readonly string[] {
    // Include local, not-yet-added inputs in local preflight as well.
    return (this.#listed ??= [
      ...new Set([
        ...this.tracked(),
        ...git(this.root, ["ls-files", "--others", "--exclude-standard", "-z"])
          .split("\0")
          .filter(Boolean),
      ]),
    ]);
  }
  content(path: string): string | Buffer {
    let content = this.#contents.get(path);
    if (content === undefined) {
      const full = join(this.root, path);
      if (lstatSync(full).isSymbolicLink()) content = this.reader.readlink(full);
      else {
        const bytes = this.reader.readFile(full);
        content = bytes.indexOf(0) === -1 ? this.reader.decode(bytes) : bytes;
      }
      this.#contents.set(path, content);
    }
    return content;
  }
}

/** `/\bword\b/` over the bytes of a file that is never decoded: UTF-8 maps ASCII bytes to themselves and nothing else to a word character. */
function hasWord(bytes: Buffer, word: string): boolean {
  const isWord = (byte?: number) =>
    byte !== undefined && byte < 0x80 && /\w/.test(String.fromCharCode(byte));
  for (let at = bytes.indexOf(word); at !== -1; at = bytes.indexOf(word, at + 1))
    if (!isWord(bytes[at - 1]) && !isWord(bytes[at + word.length])) return true;
  return false;
}

/** Fail closed to ordinary affected discovery unless every changed input is an
 * independent Bun test. Text references deliberately include prose and strings;
 * basename matching catches relative imports and extensionless command names.
 */
export function independentTests(
  root: string,
  changed: readonly string[],
  view = new TreeView(root),
): string[] | undefined {
  const prose = (path: string) => /\.(md|mdx|txt)$/.test(path) || path === "LICENSE";
  const candidates = changed.filter(
    (path) =>
      !prose(path) ||
      path.startsWith("tests/") ||
      path.startsWith(`${TOOLING_ROOT}/`) ||
      /^packages\/[^/]+\/(src|fixtures|tests|skills|migrations|assets)\//.test(path),
  );
  if (
    !candidates.length ||
    candidates.some(
      (path) =>
        !(/^(?:packages\/[^/]+\/|tests\/)/.test(path) || path.startsWith(`${TOOLING_ROOT}/`)) ||
        path
          .split("/")
          .slice(0, -1)
          .some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules") ||
        !/(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(path),
    )
  )
    return undefined;
  try {
    const tracked = view.tracked(),
      trackedSet = new Set(tracked);
    // Expanded build inventories catch glob includes/extends without literal
    // basename references. Tests emitted as package code are not independent.
    for (const configPath of tracked.filter((path) =>
      /^packages\/[^/]+\/tsconfig\.build\.json$/.test(path),
    )) {
      const path = join(root, configPath);
      const config = ts.readConfigFile(path, ts.sys.readFile);
      if (config.error) return undefined;
      const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(path));
      if (
        parsed.errors.length ||
        parsed.fileNames.some((path) =>
          candidates.includes(relative(root, path).replaceAll("\\", "/")),
        )
      )
        return undefined;
    }
    const stems: [file: string, stem: string, bytes: Buffer][] = [];
    for (const file of candidates) {
      if (!trackedSet.has(file) || !lstatSync(join(root, file)).isFile()) return undefined;
      const content = view.content(file);
      if (typeof content === "string" ? /\bexport\b/.test(content) : hasWord(content, "export"))
        return undefined;
      const stem = basename(file).replace(/\.[^.]+$/, "");
      stems.push([file, stem, Buffer.from(stem)]);
    }
    // Any other tracked file can consume this input, including another changed
    // test. Unreadable/deleted paths and unknown modes refuse the optimization.
    // One pass serves every candidate.
    for (const other of tracked) {
      const content = view.content(other);
      for (const [file, stem, bytes] of stems)
        if (
          other !== file &&
          (typeof content === "string" ? content.includes(stem) : content.includes(bytes))
        )
          return undefined;
    }
    return candidates.sort();
  } catch {
    return undefined;
  }
}

export function planChecks(
  changed: readonly string[],
  packages: readonly Workspace[],
  root = resolve(import.meta.dir, ".."),
  enableConsumerSelection = true,
  listSpecs: (root: string) => SpecPair[] = listBrowserSpecs,
  view = new TreeView(root),
): CheckPlan {
  // Explicit roots identify a real harness; two-argument synthetic workspace diagnostics stay conservative.
  const explicitRoot = arguments.length >= 3;
  const specs =
    explicitRoot && enableConsumerSelection ? browserDeterminismSpecs(root, changed) : [];
  // The installed runner's listing runs beside the unit import graph once the plan knows it will
  // list (#5808): a changed spec needs it, and so does a scoped plan's closure selection. A
  // started listing is always waited for, so none outlives its plan.
  let started: (() => SpecPair[]) | undefined;
  const start = () => {
    if (explicitRoot && listSpecs === listBrowserSpecs) started ??= startBrowserSpecListing(root);
  };
  if (specs.length) start();
  try {
    const plan = planBeforeBrowserClosures(
      changed,
      packages,
      root,
      enableConsumerSelection,
      explicitRoot,
      undefined,
      view,
      start,
    );
    // Category selection and spec repetition read one listing: Vitest lists its files once per plan.
    let listing: SpecPair[] | undefined, unavailable: unknown;
    const list = (from: string) => {
      if (!listing && unavailable === undefined) {
        try {
          listing = started && from === root ? started() : listSpecs(from);
        } catch (error) {
          unavailable = error ?? new Error("Vitest file listing failed");
        }
      }
      if (!listing) throw unavailable;
      return listing;
    };
    const selected =
      explicitRoot && !plan.global
        ? selectBrowserClosures(plan, discoverBrowserClosures(root, list, view))
        : plan;
    // Main pushes and their red-main replans pass enableConsumerSelection=false: repetition is pre-merge proof.
    const determinism =
      explicitRoot && enableConsumerSelection ? determinismTests(root, changed) : [];
    return {
      ...selected,
      ...(determinism.length ? { determinism } : {}),
      ...(specs.length
        ? { browserDeterminism: browserDeterminismPairs(specs, () => list(root)) }
        : {}),
    };
  } finally {
    if (started)
      try {
        started();
      } catch {
        // The plan has already received this outcome, or left without needing it.
      }
  }
}

/**
 * The Vitest browser, layout and story specs among `changed` that exist in
 * this checkout: what a change adds or modifies, never what it deletes
 * (#4163). `isRepeatedSpec` (scripts/browser-determinism-plan.ts) owns the
 * patterns; a changed helper matches none of them.
 */
export function browserDeterminismSpecs(root: string, changed: readonly string[]): string[] {
  return [...new Set(changed)]
    .filter(
      (path) =>
        isRepeatedSpec(path) &&
        lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true,
    )
    .sort();
}

/**
 * Each changed spec as the project/file pairs Vitest's own listing reports
 * for it. A listing that cannot be established is an error, never an empty
 * selection: a changed spec must not skip its repetitions silently.
 */
export function browserDeterminismPairs(
  specs: readonly string[],
  list: () => SpecPair[],
): SpecPair[] {
  let listing: SpecPair[];
  try {
    listing = list();
  } catch (error) {
    throw new Error(
      `Cannot expand ${specs.length} changed browser spec(s) to project/file pairs: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return expandSpecs(specs, listing);
}

/**
 * The Bun test files among `changed` that exist in this checkout: what a
 * change adds or modifies, never what it deletes (#4109). Same roots, name
 * suffixes and directory exclusions as `discoverTests` (scripts/test-shards.ts).
 */
export function determinismTests(root: string, changed: readonly string[]): string[] {
  return [...new Set(changed)]
    .filter(
      (path) =>
        (/^(?:packages|tests)\//.test(path) || path.startsWith(`${TOOLING_ROOT}/`)) &&
        /(?:\.test|\.spec|_test|_spec)\.(?:[cm]?[jt]s|[jt]sx)$/i.test(basename(path)) &&
        !path
          .split("/")
          .slice(0, -1)
          .some((part) => part.startsWith(".") || part.toLowerCase() === "node_modules") &&
        lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true,
    )
    .sort();
}

/**
 * Everything unit proof reads from a real-root plan: `planChecks` before its
 * browser-closure selection, which changes only the browser, layout,
 * endurance and captures categories. Skips the synchronous Vitest listing
 * that closure discovery runs (#2465).
 */
export function planUnitChecks(
  changed: readonly string[],
  packages: readonly Workspace[],
  root: string,
  graph?: UnitImportGraph,
  view = new TreeView(root),
): CheckPlan {
  return planBeforeBrowserClosures(changed, packages, root, true, true, graph, view);
}

function planBeforeBrowserClosures(
  changed: readonly string[],
  packages: readonly Workspace[],
  root: string,
  enableConsumerSelection: boolean,
  explicitRoot: boolean,
  graph: UnitImportGraph | undefined,
  view: TreeView,
  beforeConsumers?: () => void,
): CheckPlan {
  const fileTests = Object.entries(FILE_INPUT_TESTS)
    .filter(([, inputs]) => changed.some((path) => inputs.some((input) => input.test(path))))
    .map(([test]) => test);
  const leaves =
    root && enableConsumerSelection ? independentTests(root, changed, view) : undefined;
  if (leaves) {
    const affected = [
      ...new Set(
        leaves.filter((file) => file.startsWith("packages/")).map((file) => file.split("/")[1]!),
      ),
    ].sort();
    if (affected.every((dir) => packages.some((pkg) => pkg.dir === dir))) {
      const groups = [
        ...affected,
        ...(leaves.some((file) => file.startsWith("tests/") || file.startsWith(`${TOOLING_ROOT}/`))
          ? ["tooling"]
          : []),
      ];
      const tests = [
        ...new Set([...groups.flatMap((dir) => FAST_TESTS[dir] ?? []), ...fileTests]),
      ].sort();
      return {
        changed: [...changed].sort(),
        affected,
        global: false,
        typecheck: true,
        tests,
        unitTests: [...new Set([...leaves, ...tests])].sort(),
        pack: false,
        local: {
          fullTests: true,
          browser: false,
          layout: false,
          captures: false,
          runtime: false,
          endurance: false,
        },
      };
    }
  }
  const dirs = new Set(packages.map((p) => p.dir));
  const packagePaths = changed.filter((path) => path.startsWith("packages/"));
  const direct = packagePaths.map((path) => path.split("/")[1]!);
  // Unknown roots fail open to checking, not to skipping. Prose and changeset
  // entries retain their file-reading invariants without buying heavy proof.
  const prose = (path: string) =>
    /\.(md|mdx|txt)$/.test(path) ||
    path.startsWith(".changeset/") ||
    path.startsWith("docs/") ||
    path.startsWith(".github/ISSUE_TEMPLATE/") ||
    path === "LICENSE";
  const rootChange = changed.some((path) => /^(?:scripts|tests|experiments|website)\//.test(path));
  const global =
    rootChange ||
    changed.some(
      (path) =>
        path.startsWith(".github/workflows/") ||
        path === "bun.lock" ||
        path === "package.json" ||
        path === ".changeset/config.json" ||
        (!path.startsWith("packages/") &&
          !path.startsWith("template/") &&
          !path.startsWith("api-report/") &&
          !prose(path)),
    ) ||
    direct.some((dir) => !dirs.has(dir));
  const affected = global ? [...dirs].sort() : affectedWorkspaces(direct, packages);
  // Fixture Markdown and shipped skills are behavioral inputs too; only
  // package prose outside those domains can avoid the affected checks.
  const packageCode = packagePaths.some(
    (path) =>
      !/\.(md|mdx|txt)$/.test(path) ||
      /^packages\/[^/]+\/(src|fixtures|tests|skills|migrations|assets)\//.test(path),
  );
  const typedInputs = packagePaths.some((path) => /\.(?:[cm]?[jt]sx?|json|toml)$/.test(path));
  const tooling =
    global ||
    changed.some(
      (path) =>
        path.startsWith("api-report/") ||
        path.startsWith("template/") ||
        path.startsWith("docs/decisions/"),
    );
  const contract =
    global ||
    packagePaths.some((path) => /^packages\/[^/]+\/(src\/|package\.json$)/.test(path)) ||
    changed.some((path) => path.startsWith("api-report/"));
  const groups = [
    ...(tooling ? ["tooling"] : []),
    ...(contract ? ["contract"] : []),
    ...(packageCode || global ? affected : []),
  ];
  const tests = [
    ...new Set([...groups.flatMap((group) => FAST_TESTS[group] ?? []), ...fileTests]),
  ].sort();
  const ships = packagePaths.some((path) => {
    const [, dir, ...rest] = path.split("/");
    const relative = rest.join("/");
    const pkg = packages.find((p) => p.dir === dir);
    return (
      !pkg ||
      relative === "package.json" ||
      relative === "LICENSE" ||
      pkg.files.some(
        (file) =>
          relative === file.replace(/\/$/, "") ||
          relative.startsWith(file.replace(/\/$/, "") + "/"),
      )
    );
  });
  const ui = affected.some((dir) =>
    ["ui-sdk", "ui-kit", "ui-react", "ui-server", "render-template", "geo"].includes(dir),
  );
  const captureInputs = changed.some(
    (path) =>
      path === "docs/process/feature-captures.md" ||
      path.startsWith("scripts/capture") ||
      path.startsWith("scripts/captures/"),
  );
  let plan: CheckPlan = {
    changed: [...changed].sort(),
    affected,
    global,
    ...(rootChange ? { reason: "root change" } : {}),
    typecheck:
      global ||
      typedInputs ||
      changed.some((path) => path.startsWith("template/") && /\.[cm]?[jt]sx?$/.test(path)),
    tests,
    pack: global || ships,
    local: {
      fullTests:
        global ||
        packageCode ||
        changed.some((path) => path.startsWith("template/") && !prose(path)),
      browser: (global || packageCode) && ui,
      layout: (global || packageCode) && ui,
      captures: captureInputs || ((global || packageCode) && ui),
      endurance: (global || packageCode) && ui,
      runtime:
        global ||
        (packageCode &&
          affected.some((dir) =>
            [
              "ui-backend-claude",
              "ui-backend-pi",
              "ui-server",
              "ui-render-puppeteer",
              "scrape",
              "core",
              "ui-react",
            ].includes(dir),
          )),
    },
  };
  if (explicitRoot && packageCode && !global) {
    beforeConsumers?.();
    plan = addUnitImportConsumers(plan, root, graph, packages, view);
  }
  return plan;
}

/** Global dependency/tooling changes remain exhaustive; selected categories remain complete. */
export function selectBrowserClosures(plan: CheckPlan, closures: BrowserClosures): CheckPlan {
  if (plan.global) return plan;
  const local = { ...plan.local };
  for (const category of ["browser", "layout", "endurance", "captures"] as const)
    local[category] = closureSelects(plan.changed, closures[category], local[category]);
  return { ...plan, local };
}

/** Narrow inventories use fewer nonempty partitions. The cap follows the plan's
 * cadence: `UNIT_PARTITIONS` (`scripts/proof-shards.ts`) is its one owner (#4108). */
export function unitShards(plan: CheckPlan): number[] {
  return unitPartitions(plan.cadence, plan.unitTests?.length);
}

/** Partition numbers the `determinism` matrix runs (#4117): one while the
 * selection fits one job's capacity at its repetition count, more when it is
 * split by reviewed weight. Throws for a selection beyond the maximum, so the
 * metadata job fails before any partition starts. An unselected plan publishes
 * one number: its job is skipped, and the matrix expression is never empty. */
export function determinismShards(plan: CheckPlan): number[] {
  if (!proofSelections(plan).determinism) return [1];
  return planPartitions(plan.determinism!, { cadence: plan.cadence }).partitions.map(
    (_, index) => index + 1,
  );
}

/** Partition numbers the `browser_determinism` matrix runs (#4163), by the same rule as
 * `determinismShards`: the planned partitions of a selected plan, and one number for an
 * unselected one. A selection beyond the maximum throws here, in the metadata job. */
export function browserDeterminismShards(plan: CheckPlan): number[] {
  if (!proofSelections(plan).browser_determinism) return [1];
  return planBrowserPartitions(plan.browserDeterminism!, { cadence: plan.cadence }).partitions.map(
    (_, index) => index + 1,
  );
}

export type ProofCadence =
  | "draft"
  | "feedback"
  | "feedback-heavy"
  | "confirmation"
  | "integrated"
  | "exhaustive";

/** A draft heavy feedback dispatch names its PR and head; ci.yml's bare dispatch declares no inputs. */
export function heavyFeedbackDispatch(env: NodeJS.ProcessEnv, event: any): boolean {
  return (
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    event?.inputs?.pr !== undefined &&
    event?.inputs?.head_sha !== undefined
  );
}

/** A request is an event, never a sticky label that can approve a later head.
 * `feedback-heavy` selects like confirmation but is never proof (#3272). */
export function proofCadence(env: NodeJS.ProcessEnv, event: any): ProofCadence {
  if (heavyFeedbackDispatch(env, event)) return "feedback-heavy";
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    if (event.pull_request?.draft === true) return "draft";
    if (["opened", "reopened", "ready_for_review"].includes(event.action)) return "confirmation";
    return "feedback";
  }
  if (env.GITHUB_EVENT_NAME === "push") return "integrated";
  if (["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? "")) return "exhaustive";
  throw new Error("Unknown proof event: confirmation cannot be inferred");
}

/** Explicit false outputs distinguish intentional exclusions from missing proof.
 * Ready confirmation runs only the fast categories; post-merge categories run on
 * every main squash (integrated), on exhaustive runs and on requested draft
 * heavy feedback (the 2026-11-10 hybrid ruling). */
export function proofSelections(plan: CheckPlan, draft = false): Record<string, boolean> {
  const feedback = plan.cadence === "feedback";
  const confirmation = plan.cadence === "confirmation";
  draft ||= plan.cadence === "draft";
  // Changed Bun tests repeat under load at every pull-request cadence, drafts
  // included, and in draft heavy feedback; never on main (2026-11-16 ruling, #4109).
  const premerge = !["integrated", "exhaustive"].includes(plan.cadence ?? "");
  const determinism = premerge && (plan.determinism?.length ?? 0) > 0;
  // Changed Vitest specs repeat in the pinned container at the same cadences (2026-11-17 ruling, #4163).
  const browser_determinism = premerge && (plan.browserDeterminism?.length ?? 0) > 0;
  return {
    ...Object.fromEntries(
      Object.entries({
        verify: plan.typecheck || ((feedback || !plan.local.fullTests) && plan.tests.length > 0),
        pack: !feedback && plan.pack,
        unit: !feedback && plan.local.fullTests,
        browser: !feedback && plan.local.browser,
        layout: !feedback && plan.local.layout,
        captures: !feedback && plan.local.captures,
        runtime: !feedback && plan.local.runtime,
        runtime_host: !feedback && plan.local.runtime,
        endurance: !feedback && plan.local.endurance,
      }).map(([name, selected]) => [
        name,
        !draft && !(confirmation && isPostMerge(name as Category)) && selected,
      ]),
    ),
    determinism,
    browser_determinism,
  };
}

/** --no-renames includes BOTH sides of a rename; NUL delimiters retain spaces. */
export function changedFiles(
  root: string,
  base: string,
  head = "HEAD",
  mergeBase = true,
  working = false,
): string[] {
  if (!base || /^0+$/.test(base)) throw new Error("A reachable, nonzero diff base is required");
  const from = git(root, ["rev-parse", "--verify", `${base}^{commit}`], PLAN_GIT).trim();
  const to = git(root, ["rev-parse", "--verify", `${head}^{commit}`], PLAN_GIT).trim();
  const start = mergeBase ? git(root, ["merge-base", from, to], PLAN_GIT).trim() : from;
  const paths = git(root, ["diff", "--name-only", "--no-renames", "-z", start, to, "--"], PLAN_GIT)
    .split("\0")
    .filter(Boolean);
  if (working) {
    paths.push(
      ...git(root, ["diff", "--name-only", "--no-renames", "-z", to, "--"])
        .split("\0")
        .filter(Boolean),
    );
    paths.push(
      ...git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
        .split("\0")
        .filter(Boolean),
    );
  }
  return [...new Set(paths)].sort();
}

export function planFromEnvironment(
  root: string,
  env: NodeJS.ProcessEnv,
  redMain: RedMainRecord | null = null,
): CheckPlan {
  // Draft heavy feedback plans its PR's affected selection against the PR base (#3272).
  const feedback = env.GITHUB_EVENT_NAME === "workflow_dispatch" && Boolean(env.FEEDBACK_PR);
  if (!feedback && ["api", "schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME ?? ""))
    return planChecks(["package.json"], workspaces(root), root);
  const pr = feedback || env.GITHUB_EVENT_NAME === "pull_request";
  const base = pr ? env.BASE_SHA : env.BEFORE_SHA;
  if (!base || !env.HEAD_SHA) throw new Error("CI requires BASE_SHA/BEFORE_SHA and HEAD_SHA");
  const packages = workspaces(root),
    plan = planChecks(changedFiles(root, base, env.HEAD_SHA, pr), packages, root, pr);
  return env.GITHUB_EVENT_NAME === "push"
    ? includeRedSet(plan, redMain, (changed) => planChecks(changed, packages, root, false))
    : plan;
}

/**
 * Every job of one main run reads the same coordination snapshot: the
 * metadata job resolves it once and later jobs receive its object ID.
 */
export function redMainSnapshot(
  root: string,
  requested: string | undefined,
): { oid: string; record: RedMainRecord | null } {
  const attempt = (args: string[]) => {
    for (let index = 0; ; index++) {
      try {
        return git(root, args, PLAN_GIT).trim();
      } catch (error) {
        if (index === 2) throw error;
        Bun.sleepSync(1000 * 2 ** index);
      }
    }
  };
  let oid = requested;
  if (!oid)
    oid = attempt(["ls-remote", "--refs", "origin", RED_MAIN_REF]).split(/\s+/)[0] || "none";
  if (oid === "none") return { oid, record: null };
  if (!/^[a-f0-9]{40}$/.test(oid)) throw new Error("Invalid red-main coordination snapshot");
  attempt(["fetch", "--no-tags", "origin", oid]);
  return {
    oid,
    record: redMainFile(git(root, ["ls-tree", oid], PLAN_GIT), (name) =>
      git(root, ["show", `${oid}:${name}`], PLAN_GIT),
    ),
  };
}

if (import.meta.main) {
  try {
    const root = resolve(import.meta.dir, "..");
    const red =
      process.env.GITHUB_EVENT_NAME === "push"
        ? redMainSnapshot(root, process.env.RED_MAIN_OID)
        : null;
    const plan = planFromEnvironment(root, process.env, red?.record ?? null);
    if (process.env.GITHUB_ACTIONS === "true" && !process.env.GITHUB_EVENT_PATH)
      throw new Error("Hosted proof requires GITHUB_EVENT_PATH");
    // Standalone planner diagnostics preserve complete selection; only an actual
    // event requests hosted confirmation, enforced again by the final gate.
    const event = process.env.GITHUB_EVENT_PATH
      ? await Bun.file(process.env.GITHUB_EVENT_PATH).json()
      : undefined;
    if (event) plan.cadence = proofCadence(process.env, event);
    const path = process.env.CI_PLAN_PATH ?? join(root, "tmp/ci-plan.json");
    await Bun.write(path, JSON.stringify(plan, null, 2) + "\n");
    const draft = process.env.PR_DRAFT === "true";
    const selections = proofSelections(plan, draft);
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `unit_shards=${JSON.stringify(unitShards(plan))}\n` +
          `determinism_shards=${JSON.stringify(determinismShards(plan))}\n` +
          `browser_determinism_shards=${JSON.stringify(browserDeterminismShards(plan))}\n` +
          `cadence=${plan.cadence ?? "diagnostic"}\n` +
          `red_main_oid=${red?.oid ?? ""}\n` +
          Object.entries(selections)
            .map(([name, selected]) => `${name}=${selected}\n`)
            .join(""),
      );
    console.log(
      JSON.stringify(
        {
          ...plan,
          draft,
          event: event && {
            name: process.env.GITHUB_EVENT_NAME,
            action: event.action,
            head: event.pull_request?.head?.sha ?? process.env.GITHUB_SHA,
            base: event.pull_request?.base?.sha ?? event.before,
          },
        },
        null,
        2,
      ),
    );
    // The coordinator clears a record only from a green run that printed it here.
    if (plan.redMain) console.log(`BRAIN_RED_MAIN_INCLUDED ${JSON.stringify(plan.redMain)}`);
    if (event)
      console.log(
        `BRAIN_TIMING_CONTEXT ${JSON.stringify({
          cadence: plan.cadence,
          global: plan.global,
          head: event.pull_request?.head?.sha ?? process.env.GITHUB_SHA,
        })}`,
      );
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
