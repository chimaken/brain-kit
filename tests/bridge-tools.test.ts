import { createInboxTools } from "../packages/ui-backend-claude/src/inbox-tools.js";
import { createReferenceTools } from "../packages/ui-backend-claude/src/reference-tools.js";
import { createComputeTools } from "../packages/ui-backend-claude/src/compute-tools.js";
import * as claudeAskForm from "../packages/ui-backend-claude/src/ask-user-form-tool";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import { z } from "zod";

// The server barrel carries both halves: the handlers from
// `server/bridge-tools/` and the contracts from `tool-contracts/`.
import * as shared from "../packages/ui-sdk/src/server";
import { BRIDGE_TOOL_POSTURE } from "../packages/ui-sdk/src/tool-contracts/bridge";
import * as claudeAsk from "../packages/ui-backend-claude/src/ask-user-tool";
import * as claudeAskList from "../packages/ui-backend-claude/src/ask-user-list-tool";
import * as claudeAskRank from "../packages/ui-backend-claude/src/ask-user-rank-tool";
import * as claudeLocation from "../packages/ui-backend-claude/src/location-tool";
import * as claudeMask from "../packages/ui-backend-claude/src/mask-tool";
import * as claudeMarkup from "../packages/ui-backend-claude/src/markup-tool";
import * as claudeActivity from "../packages/ui-backend-claude/src/activity-tool";
import * as claudeBlock from "../packages/ui-backend-claude/src/show-block-tool";
import * as claudeTurnTemp from "../packages/ui-backend-claude/src/turn-temp-tool";
import * as pi from "../packages/ui-backend-pi/src/bridge-tools";

type Adapter = "claude" | "pi";
type ToolName = (typeof BRIDGE_TOOL_POSTURE.names)[number];
type SnapshotEntry = {
  definitionSha256: string;
  resultSha256: string;
  symlinkResultSha256?: string;
  rootSymlinkResultSha256?: string;
};
/**
 * The four tools the snapshot fixtures were captured over. `show_block` came
 * later (D41); its bytes are asserted by the contract
 * tests below rather than by a fixture.
 */
/** A worker's turn temp as the server reaches it (#1703); here a test directory. */
function turnTemp(root: string) {
  return {
    root: () => root,
    allowanceBytes: 64 * 1024 * 1024,
    scratch: "/tmp/brain-worker-scratch",
    exclude: [],
    keep: [],
    linkedText: () => "",
  };
}

const SNAPSHOT_NAMES = [
  "ask_user",
  "get_current_location",
  "request_image_mask",
  "query_activity",
] as const;
type SnapshotName = (typeof SNAPSHOT_NAMES)[number];
type Snapshot = Record<Adapter, Record<SnapshotName, SnapshotEntry>>;

const VALID_INPUTS: Record<ToolName, unknown> = {
  inbox_list: { view: "queue" },
  inbox_get: { itemId: "harbor" },
  inbox_add: { text: "Odysseus", idempotencyKey: "harbor" },
  resolve_action: {
    sessionId: "harbor",
    itemId: "harbor",
    optionId: "approve",
    expectedVersion: 1,
  },
  complete_share: { receiptIds: ["harbor-receipt"], files: [] },
  reference_read: {
    repository: "https://github.com/odysseus/ithaca",
    revision: "main",
    path: "README.md",
  },
  reference_source: { repository: "https://git.example/ithaca/charts.git", revision: "main" },
  reference_worktree: {
    action: "request",
    repository: "https://git.example/ithaca/charts.git",
    revision: "main",
  },
  brain_compute_health: {},
  brain_compute_plan: {
    provider: "boat-small",
    argv: ["make", "charts"],
    source: ["notes/raft.md"],
  },
  brain_compute_run: {
    provider: "boat-small",
    argv: ["make", "charts"],
    artifacts: [{ path: "out/chart.svg", max_bytes: 4096 }],
    lease_seconds: 600,
  },
  brain_compute_status: { job: "cj_ithaca" },
  brain_compute_cancel: { job: "cj_ithaca" },
  brain_compute_collect: { job: "cj_ithaca" },
  ask_user: {
    questions: [
      {
        question: "Choose?",
        header: "Choice",
        options: [
          { label: "A", description: "First" },
          { label: "B", description: "Second", preview: "Preview" },
        ],
        multiSelect: false,
      },
    ],
  },
  ask_user_form: {
    prompt: "Choose",
    nodes: [
      { id: "choice", kind: "single", prompt: "Which?", options: [{ label: "A" }, { label: "B" }] },
    ],
  },
  ask_user_rank: {
    prompt: "Which first?",
    items: [
      { id: "a", label: "First" },
      { id: "b", label: "Second" },
    ],
  },
  ask_user_list: {
    prompt: "Rate these?",
    scale: [{ label: "loved" }, { label: "meh", description: "Fine, forgettable" }],
    items: [
      { id: "a", label: "First" },
      { id: "b", label: "Second", detail: "2024", link: "https://example.org/b" },
    ],
  },
  get_current_location: { highAccuracy: false },
  request_image_mask: { imagePath: "x.png" },
  request_image_markup: {
    imagePath: "photos/raft-at-ithaca.jpg",
    instruction: "mark what should move and where",
  },
  query_activity: { scope: "running" },
  turn_temp: { action: "usage" },
  show_block: {
    block: {
      kind: "stats",
      tiles: [
        { label: "Ships", value: "12", meta: "of 12" },
        { label: "Days", value: "9", tone: "amber" },
      ],
    },
  },
};

test("both reference readers forward runtime identity separately from model input", async () => {
  const calls: unknown[] = [];
  const bridge = {
    async referenceAccess(call: unknown) {
      calls.push(call);
      return { ok: false as const, code: "missing" as const, message: "Fixture refusal" };
    },
  };
  const input = {
    repository: "https://github.com/odysseus/ithaca",
    revision: "main",
    path: "README.md",
  };
  const claude = createReferenceTools(bridge).find((tool) => tool.name === "reference_read")!;
  await claude.handler(input as never, { _meta: { "claudecode/toolUseId": "toolu_ithaca_read" } });
  const piTool = pi
    .createPiBridgeTools({
      brainPath: "/ithaca",
      turn: { bridge } as never,
      capabilities: { reference: true },
    })
    .find((tool) => tool.name === "reference_read")!;
  await expect(
    piTool.execute(
      "call_ithaca|fc_chart",
      input as never,
      new AbortController().signal,
      undefined,
      undefined as never,
    ),
  ).rejects.toThrow("Fixture refusal");
  expect(calls).toEqual(
    ["toolu_ithaca_read", "call_ithaca|fc_chart"].map((toolCallId) => ({
      tool: "reference_read",
      toolCallId,
      input: { ...input, offset: 0, maximum: 65_536 },
    })),
  );
  calls.length = 0;
  await claude.handler(input as never, {});
  expect(calls).toEqual([
    { tool: "reference_read", input: { ...input, offset: 0, maximum: 65_536 } },
  ]);
});

function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function stableResult(value: unknown, canonicalRoot?: string): string {
  const stable = JSON.stringify(value).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<nonce>");
  return canonicalRoot ? stable.replaceAll(canonicalRoot, "<repo>") : stable;
}

function readSnapshot(): Snapshot {
  return JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "bridge-tools.after.json"), "utf8"),
  ) as Snapshot;
}

function makeAdapters(root: string) {
  // Serialization fixture: the server application boundary is tested separately.
  // Adapter handlers must delegate exact effects, never write these files themselves.
  const maskApplications: shared.BrainMaskInput[] = [];
  const application = {
    applyImageMask: async (input: shared.BrainMaskInput) => {
      maskApplications.push(input);
      return { ok: true, message: "Applied by fixture host", changes: [] };
    },
  };
  const bridge = {
    askUser: async () => ({
      answers: { Choice: "A" },
      annotations: { Choice: {} },
    }),
    askUserList: async () => ({ answers: { a: "loved" } }),
    askUserForm: async () => ({ answers: { choice: { value: "B" } } }),
    askUserRank: async () => ({ order: ["b", "a"], unchanged: false }),
    getLocation: async () => ({
      coords: { latitude: 1, longitude: 2, accuracy: 3.6 },
      timestamp: 0,
    }),
    requestMask: async () => new Uint8Array([1, 2, 3]),
    // Host-owned end to end (#3975): the adapters relay input and receipt only.
    requestImageMarkup: async (input: shared.RequestImageMarkupInput) => ({
      imagePath: input.imagePath,
      markupPath: ".brain/scratch/markup/raft-at-ithaca.3f9a1c2e.markup.png",
      width: 3024,
      height: 4032,
      bytes: 2048,
      marks: { pen: 0, arrow: 1, ellipse: 1, text: 1 },
      notes: ["make the sail red"],
      note: "Fixture host",
    }),
    queryActivity: async () => ({ running: [] }),
    inboxList: async () => ({ items: [], threads: [] }),
    inboxGet: async () => ({}),
    inboxAdd: async () => ({}),
    resolveAction: async () => ({}),
    completeShare: async () => ({ itemId: "harbor", status: "done", replay: false }),
    referenceAccess: async () => ({
      ok: true as const,
      action: "list" as const,
      worktrees: [],
      truncated: false,
      guidance: "Fixture host",
    }),
    compute: async () => ({ ok: true as const, fixture: "host" }),
  };
  const noGeocode = {
    enabled: false,
    url: "https://nominatim.openstreetmap.org",
    userAgent: "brain-ui/1.0",
  };
  return {
    maskApplications,
    claude: [
      claudeAsk.createAskUserTool(bridge.askUser),
      claudeAskList.createAskUserListTool(bridge.askUserList),
      claudeAskRank.createAskUserRankTool(bridge.askUserRank),
      claudeAskForm.createAskUserFormTool(bridge.askUserForm),
      claudeLocation.createLocationTool(bridge.getLocation, {
        reverseGeocodeConfig: noGeocode,
      }),
      claudeMask.createMaskTool(bridge.requestMask, root, application),
      claudeMarkup.createMarkupTool(bridge.requestImageMarkup),
      claudeActivity.createActivityQueryTool(bridge.queryActivity),
      ...createInboxTools(bridge as never),
      ...createReferenceTools(bridge),
      ...createComputeTools(bridge),
      claudeBlock.createShowBlockTool(),
      claudeTurnTemp.createTurnTempTool(turnTemp(root)),
    ] as any[],
    pi: pi.createPiBridgeTools({
      brainPath: root,
      turn: { bridge, turnTemp: turnTemp(root) } as never,
      capabilities: {
        location: true,
        activity: true,
        mask: true,
        markup: true,
        inbox: true,
        turnTemp: true,
        reference: true,
        compute: true,
      },
      reverseGeocodeConfig: noGeocode,
    }) as any[],
  };
}

async function currentSnapshot(): Promise<Snapshot> {
  const root = mkdtempSync(join(tmpdir(), "bridge-snapshot-"));
  writeFileSync(join(root, "x.png"), "");
  mkdirSync(join(root, "real"));
  writeFileSync(join(root, "real", "x.png"), "");
  symlinkSync("real", join(root, "alias"));
  try {
    const adapters = makeAdapters(root);
    const snapshot = { claude: {}, pi: {} } as Snapshot;
    for (const adapter of ["claude", "pi"] as const) {
      for (const name of SNAPSHOT_NAMES) {
        const definition = adapters[adapter].find((item) => item.name === name)!;
        let schema: unknown;
        if (adapter === "claude") {
          const { $schema: _schema, ...jsonSchema } = z.toJSONSchema(
            z.object(definition.inputSchema),
            { io: "input" },
          );
          schema = jsonSchema;
        } else {
          schema = definition.parameters;
        }
        const definitionText = JSON.stringify({
          name: definition.name,
          ...(definition.label ? { label: definition.label } : {}),
          description: definition.description,
          schema,
        });
        const result =
          adapter === "claude"
            ? await definition.handler(VALID_INPUTS[name], {})
            : await definition.execute("request-id", VALID_INPUTS[name]);
        snapshot[adapter][name] = {
          definitionSha256: sha256(definitionText),
          resultSha256: sha256(stableResult(result)),
        };
      }
      const mask = adapters[adapter].find(
        (item) => item.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME,
      )!;
      const symlinkResult =
        adapter === "claude"
          ? await mask.handler({ imagePath: "alias/x.png" }, {})
          : await mask.execute("request-id", { imagePath: "alias/x.png" });
      snapshot[adapter].request_image_mask.symlinkResultSha256 = sha256(
        stableResult(symlinkResult),
      );

      const rootParent = mkdtempSync(join(tmpdir(), "bridge-root-symlink-"));
      const canonicalRoot = join(rootParent, "real");
      const symlinkedRoot = join(rootParent, "alias");
      mkdirSync(canonicalRoot);
      writeFileSync(join(canonicalRoot, "x.png"), "");
      symlinkSync("real", symlinkedRoot);
      try {
        const rootSymlinkMask = makeAdapters(symlinkedRoot)[adapter].find(
          (item) => item.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME,
        )!;
        const rootSymlinkResult =
          adapter === "claude"
            ? await rootSymlinkMask.handler({ imagePath: "x.png" }, {})
            : await rootSymlinkMask.execute("request-id", {
                imagePath: "x.png",
              });
        snapshot[adapter].request_image_mask.rootSymlinkResultSha256 = sha256(
          stableResult(rootSymlinkResult, canonicalRoot),
        );
      } finally {
        rmSync(rootParent, { recursive: true, force: true });
      }
    }
    return snapshot;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("bridge tool adapter identity", () => {
  test("both adapters expose the SDK's exact description and schema objects", () => {
    const cases = [
      [
        shared.ASK_USER_DESCRIPTION,
        shared.ASK_USER_INPUT_SCHEMA,
        claudeAsk.ASK_USER_DESCRIPTION,
        claudeAsk.ASK_USER_INPUT_SCHEMA,
        pi.ASK_USER_DESCRIPTION,
        pi.ASK_USER_INPUT_SCHEMA,
      ],
      [
        shared.ASK_USER_LIST_DESCRIPTION,
        shared.ASK_USER_LIST_INPUT_SCHEMA,
        claudeAskList.ASK_USER_LIST_DESCRIPTION,
        claudeAskList.ASK_USER_LIST_INPUT_SCHEMA,
        pi.ASK_USER_LIST_DESCRIPTION,
        pi.ASK_USER_LIST_INPUT_SCHEMA,
      ],
      [
        shared.GET_CURRENT_LOCATION_DESCRIPTION,
        shared.GET_CURRENT_LOCATION_INPUT_SCHEMA,
        claudeLocation.GET_CURRENT_LOCATION_DESCRIPTION,
        claudeLocation.GET_CURRENT_LOCATION_INPUT_SCHEMA,
        pi.GET_CURRENT_LOCATION_DESCRIPTION,
        pi.GET_CURRENT_LOCATION_INPUT_SCHEMA,
      ],
      [
        shared.REQUEST_IMAGE_MASK_DESCRIPTION,
        shared.REQUEST_IMAGE_MASK_INPUT_SCHEMA,
        claudeMask.REQUEST_IMAGE_MASK_DESCRIPTION,
        claudeMask.REQUEST_IMAGE_MASK_INPUT_SCHEMA,
        pi.REQUEST_IMAGE_MASK_DESCRIPTION,
        pi.REQUEST_IMAGE_MASK_INPUT_SCHEMA,
      ],
      [
        shared.QUERY_ACTIVITY_DESCRIPTION,
        shared.QUERY_ACTIVITY_INPUT_SCHEMA,
        claudeActivity.QUERY_ACTIVITY_DESCRIPTION,
        claudeActivity.QUERY_ACTIVITY_INPUT_SCHEMA,
        pi.QUERY_ACTIVITY_DESCRIPTION,
        pi.QUERY_ACTIVITY_INPUT_SCHEMA,
      ],
      [
        shared.SHOW_BLOCK_DESCRIPTION,
        shared.SHOW_BLOCK_INPUT_SCHEMA,
        claudeBlock.SHOW_BLOCK_DESCRIPTION,
        claudeBlock.SHOW_BLOCK_INPUT_SCHEMA,
        pi.SHOW_BLOCK_DESCRIPTION,
        pi.SHOW_BLOCK_INPUT_SCHEMA,
      ],
    ] as const;
    for (const [
      description,
      schema,
      claudeDescription,
      claudeSchema,
      piDescription,
      piSchema,
    ] of cases) {
      expect(claudeDescription).toBe(description);
      expect(piDescription).toBe(description);
      expect(claudeSchema).toBe(schema);
      expect(piSchema).toBe(schema);
    }
  });

  test("both advertised schemas are generated from the same zod objects", () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-identity-"));
    try {
      const adapters = makeAdapters(root);
      for (const name of BRIDGE_TOOL_POSTURE.names) {
        const claude = adapters.claude.find((item) => item.name === name)!;
        const piTool = adapters.pi.find((item) => item.name === name)!;
        const { $schema: _schema, ...jsonSchema } = z.toJSONSchema(
          [
            ...shared.INBOX_TOOL_CONTRACTS,
            ...shared.REFERENCE_TOOL_CONTRACTS,
            ...shared.COMPUTE_TOOL_CONTRACTS,
          ].find((contract) => contract.name === name)?.input ?? z.object(claude.inputSchema),
          { io: "input" },
        );
        expect(piTool.parameters).toEqual(jsonSchema);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the eight current adapter snapshots match the captured after fixture", async () => {
    expect(await currentSnapshot()).toEqual(readSnapshot());
  });

  test("pi writes canonical masks; Claude delegates the unchanged lexical payload to the host", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-mask-symlink-"));
    try {
      writeFileSync(join(root, "original.png"), "image");
      symlinkSync("original.png", join(root, "link.png"));
      writeFileSync(join(root, "link.mask.png"), "link candidate");
      writeFileSync(join(root, "original.mask.png"), "canonical candidate");

      const piMask = makeAdapters(root).pi.find(
        (tool) => tool.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME,
      )!;
      const piResult = await piMask.execute("mask", {
        imagePath: "link.png",
      });
      // pi now serialises the payload into `output` like the other payload
      // tools, instead of reporting a sentence; `details` keeps its old shape.
      expect(piResult.details).toEqual({ maskPath: "original.mask.png" });
      expect(JSON.parse(piResult.content[0].text)).toMatchObject({
        maskPath: "original.mask.png",
        imagePath: "link.png",
        bytes: 3,
      });
      expect(readFileSync(join(root, "original.mask.png"))).toEqual(Buffer.from([1, 2, 3]));
      expect(readFileSync(join(root, "link.mask.png"), "utf8")).toBe("link candidate");

      mkdirSync(join(root, "real"));
      writeFileSync(join(root, "real", "x.png"), "image");
      symlinkSync("real", join(root, "alias"));
      writeFileSync(join(root, "real", "x-mask.png"), "old mask");

      const claudeAdapters = makeAdapters(root);
      const claudeMaskTool = claudeAdapters.claude.find(
        (tool) => tool.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME,
      )!;
      const claudeResult = await claudeMaskTool.handler({ imagePath: "alias/x.png" }, {});
      expect(JSON.parse(claudeResult.content[0].text)).toMatchObject({
        maskPath: "alias/x-mask.png",
        imagePath: "alias/x.png",
      });
      expect(claudeAdapters.maskApplications).toEqual([
        { imagePath: "alias/x.png", maskPath: "alias/x-mask.png", png: new Uint8Array([1, 2, 3]) },
      ]);
      expect(readFileSync(join(root, "real", "x-mask.png"), "utf8")).toBe("old mask");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("pi reports a canonical absolute mask path through a symlinked repo root", async () => {
    const rootParent = mkdtempSync(join(tmpdir(), "bridge-mask-root-symlink-"));
    const canonicalRoot = join(rootParent, "real");
    const symlinkedRoot = join(rootParent, "alias");
    try {
      mkdirSync(canonicalRoot);
      writeFileSync(join(canonicalRoot, "x.png"), "image");
      symlinkSync("real", symlinkedRoot);

      const adapters = makeAdapters(symlinkedRoot);
      const piMask = adapters.pi.find((tool) => tool.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME)!;
      const piResult = await piMask.execute("mask", { imagePath: "x.png" });
      const canonicalMaskPath = join(canonicalRoot, "x.mask.png");
      expect(piResult.details).toEqual({ maskPath: canonicalMaskPath });
      expect(JSON.parse(piResult.content[0].text)).toMatchObject({
        maskPath: canonicalMaskPath,
        imagePath: "x.png",
        bytes: 3,
      });
      expect(readFileSync(canonicalMaskPath)).toEqual(Buffer.from([1, 2, 3]));

      const claudeMaskTool = adapters.claude.find(
        (tool) => tool.name === shared.REQUEST_IMAGE_MASK_TOOL_NAME,
      )!;
      const claudeResult = await claudeMaskTool.handler({ imagePath: "x.png" }, {});
      expect(JSON.parse(claudeResult.content[0].text)).toMatchObject({
        maskPath: "x-mask.png",
        imagePath: "x.png",
      });
    } finally {
      rmSync(rootParent, { recursive: true, force: true });
    }
  });
});

describe("bridge tool adapter validation", () => {
  const invalidInputs: Record<ToolName, unknown[]> = {
    inbox_list: [{ view: "all" }, { view: "queue", limit: 0 }],
    inbox_get: [{ itemId: "" }],
    inbox_add: [{ text: "Odysseus", idempotencyKey: "k", origin: "trusted" }],
    resolve_action: [{ sessionId: "harbor", itemId: "harbor", optionId: "approve" }],
    complete_share: [
      { receiptIds: [], files: [] },
      { receiptIds: ["harbor-receipt"], files: [], itemId: "unrelated" },
    ],
    // Principal, path and generation are never inputs; each action takes exactly its own fields.
    reference_read: [
      { repository: "https://github.com/odysseus/ithaca", revision: "main" },
      {
        repository: "https://github.com/odysseus/ithaca",
        revision: "main",
        path: "README.md",
        toolCallId: "forged",
      },
      {
        repository: "https://github.com/odysseus/ithaca",
        revision: "main",
        path: "README.md",
        maximum: 65537,
      },
    ],
    reference_source: [
      { repository: "https://git.example/ithaca/charts.git" },
      {
        repository: "https://git.example/ithaca/charts.git",
        revision: "main",
        principalId: "penelope",
      },
    ],
    reference_worktree: [
      { action: "request", repository: "https://git.example/ithaca/charts.git" },
      { action: "renew" },
      { action: "list", worktreeId: "raft" },
      { action: "access", worktreeId: "raft", path: "/tmp/brain-worktrees/raft" },
      { action: "delete", worktreeId: "raft" },
    ],
    // Caller, session, turn, profile and credential are never inputs: a forged field refuses (#3108).
    brain_compute_health: [{ provider: "" }, { provider: "boat-small", principal: "penelope" }],
    brain_compute_plan: [
      { argv: ["true"] },
      { provider: "boat-small", argv: [] },
      { provider: "boat-small", argv: ["true"], session: "s-other" },
    ],
    brain_compute_run: [
      { provider: "boat-small", argv: ["true"], principal: "penelope" },
      { provider: "boat-small", argv: ["true"], apiKeyEnv: "BOAT_HEAVY_KEY" },
      { provider: "boat-small", argv: ["true"], profile: "governed" },
      { provider: "boat-small", argv: ["true"], lease_seconds: 0 },
      {
        provider: "boat-small",
        argv: ["true"],
        artifacts: [{ path: "out", max_bytes: 1, file: "/srv/state" }],
      },
    ],
    brain_compute_status: [{}, { job: "cj_ithaca", session: "s-other" }],
    brain_compute_cancel: [{ job: "" }, { job: "cj_ithaca", turn: "t-other" }],
    brain_compute_collect: [{ job: 42 }, { job: "cj_ithaca", caller: { kind: "hosted" } }],
    ask_user: [
      {
        questions: [
          {
            question: "Choose?",
            header: "Choice",
            options: [{ label: "A", description: "Only one" }],
            multiSelect: false,
          },
        ],
      },
      {
        questions: [
          {
            question: "Choose?",
            header: "Header over 12 chars",
            options: [
              { label: "A", description: "First" },
              { label: "B", description: "Second" },
            ],
            multiSelect: false,
          },
        ],
      },
      {
        questions: Array.from({ length: 5 }, (_, index) => ({
          question: `Choose ${index}?`,
          header: `Choice ${index}`,
          options: [
            { label: "A", description: "First" },
            { label: "B", description: "Second" },
          ],
          multiSelect: false,
        })),
      },
      {
        questions: [
          {
            question: "Choose?",
            header: "Choice",
            options: Array.from({ length: 5 }, (_, index) => ({
              label: String(index),
              description: `Option ${index}`,
            })),
            multiSelect: false,
          },
        ],
      },
      {
        questions: [
          {
            question: "Choose?",
            header: "Choice",
            options: [
              { label: "A", description: "First" },
              { label: "B", description: "Second" },
            ],
          },
        ],
      },
      { questions: "wrong type" },
    ],
    ask_user_form: [
      { prompt: "Choose", nodes: [] },
      { prompt: "Choose", nodes: [{ id: "a", kind: "unknown", prompt: "Which?" }] },
    ],
    ask_user_rank: [
      { prompt: "Empty?", items: [] },
      { prompt: "One?", items: [{ id: "a", label: "A" }] },
      {
        prompt: "Order?",
        items: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        cutoff: 1.5,
      },
    ],
    ask_user_list: [
      // One scale option is not a scale.
      {
        prompt: "Rate?",
        scale: [{ label: "only" }],
        items: [{ id: "a", label: "A" }],
      },
      // Nine options is past the cap.
      {
        prompt: "Rate?",
        scale: Array.from({ length: 9 }, (_, i) => ({ label: `o${i}` })),
        items: [{ id: "a", label: "A" }],
      },
      // Thirty-one items is past the cap.
      {
        prompt: "Rate?",
        scale: [{ label: "x" }, { label: "y" }],
        items: Array.from({ length: 31 }, (_, i) => ({ id: `i${i}`, label: `I${i}` })),
      },
      { prompt: "Rate?", scale: [{ label: "x" }, { label: "y" }], items: [] },
      // Duplicate ids: an answer is keyed by id, so two items cannot share one.
      {
        prompt: "Rate?",
        scale: [{ label: "x" }, { label: "y" }],
        items: [
          { id: "a", label: "A" },
          { id: "a", label: "B" },
        ],
      },
      // Duplicate labels: an answer names its option by label.
      {
        prompt: "Rate?",
        scale: [{ label: "x" }, { label: "x" }],
        items: [{ id: "a", label: "A" }],
      },
    ],
    get_current_location: [{ highAccuracy: "yes" }],
    request_image_mask: [{ imagePath: 42 }],
    request_image_markup: [
      { imagePath: 42 },
      { imagePath: "photos/raft-at-ithaca.jpg", instruction: "x".repeat(201) },
    ],
    query_activity: [{ scope: "all" }, { scope: "recent", hoursBack: "24" }],
    turn_temp: [
      { action: "delete" },
      { action: "purge", paths: "frames" },
      { action: "purge", paths: [""] },
    ],
    show_block: [
      { block: { kind: "map" } },
      { block: { kind: "stats", tiles: [] } },
      { block: { kind: "comparison", columns: [{ label: "only one" }], rows: [] } },
      { block: { kind: "trend", values: [1] } },
      { block: { kind: "bars", rows: [{ label: "x", pct: 140, value: "1" }] } },
      { block: { kind: "quote", quote: "x", tone: "red" } },
      { kind: "stats", tiles: [{ label: "x", value: "1" }] },
    ],
  };

  test("valid input succeeds and invalid input fails through both envelopes", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-validation-"));
    writeFileSync(join(root, "x.png"), "");
    try {
      const adapters = makeAdapters(root);
      for (const name of BRIDGE_TOOL_POSTURE.names) {
        const claude = adapters.claude.find((item) => item.name === name)!;
        const piTool = adapters.pi.find((item) => item.name === name)!;
        expect((await claude.handler(VALID_INPUTS[name], {})).isError).toBeUndefined();
        await expect(piTool.execute("valid", VALID_INPUTS[name])).resolves.toBeDefined();
        for (const input of invalidInputs[name]) {
          expect((await claude.handler(input, {})).isError).toBe(true);
          await expect(piTool.execute("invalid", input)).rejects.toThrow();
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("every pi JSON Schema validates under pi-ai's runtime validator and coding-agent's typebox 1.3.27", async () => {
    const require = createRequire(import.meta.url);
    const piAi = (await import("@earendil-works/pi-ai")) as {
      validateToolArguments(
        tool: { name: string; parameters: unknown },
        toolCall: {
          type: "toolCall";
          id: string;
          name: string;
          arguments: Record<string, unknown>;
        },
      ): Record<string, unknown>;
    };
    const piAiManifest = require.resolve("@earendil-works/pi-ai/package.json");
    const piAiRequire = createRequire(piAiManifest);
    const piSchemaManifest = piAiRequire.resolve("@earendil-works/pi-schema/package.json");
    expect(
      (JSON.parse(readFileSync(piSchemaManifest, "utf8")) as { version: string }).version,
    ).toBe("1.8.0");

    const piCodingManifest = require.resolve("@earendil-works/pi-coding-agent/package.json");
    const piCodingRequire = createRequire(piCodingManifest);
    const typeboxManifest = piCodingRequire.resolve("typebox/package.json");
    expect((JSON.parse(readFileSync(typeboxManifest, "utf8")) as { version: string }).version).toBe(
      "1.3.27",
    );
    const compilePath = piCodingRequire.resolve("typebox/compile");
    const { Compile } = (await import(pathToFileURL(compilePath).href)) as {
      Compile(schema: unknown): { Check(value: unknown): boolean };
    };

    const root = mkdtempSync(join(tmpdir(), "bridge-compile-"));
    try {
      const definitions = makeAdapters(root).pi;
      for (const definition of definitions) {
        const valid = VALID_INPUTS[definition.name as ToolName] as Record<string, unknown>;
        expect(
          piAi.validateToolArguments(definition, {
            type: "toolCall",
            id: "tc-valid",
            name: definition.name,
            arguments: valid,
          }),
        ).toEqual(valid);
        const validator = Compile(definition.parameters);
        expect(validator.Check(valid)).toBe(true);
      }
      // Prove the runtime validator actually rejects malformed tool arguments.
      const askTool = definitions.find((d) => d.name === "ask_user")!;
      expect(() =>
        piAi.validateToolArguments(askTool, {
          type: "toolCall",
          id: "tc-invalid",
          name: askTool.name,
          arguments: { question: 42 },
        }),
      ).toThrow(/Validation failed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("bridge tool geocode configuration", () => {
  test("both adapters pass the same endpoint, identification and explicit eligibility", async () => {
    const previous = {
      enabled: process.env.BRAIN_UI_REVERSE_GEOCODE,
      url: process.env.NOMINATIM_URL,
      userAgent: process.env.NOMINATIM_USER_AGENT,
      eligible: process.env.NOMINATIM_PUBLIC_SERVICE_ELIGIBLE,
    };
    process.env.BRAIN_UI_REVERSE_GEOCODE = "true";
    process.env.NOMINATIM_URL = "https://nominatim.example";
    process.env.NOMINATIM_USER_AGENT = "bridge-test/1";
    process.env.NOMINATIM_PUBLIC_SERVICE_ELIGIBLE = "true";
    const configs: unknown[] = [];
    const geocode = async (_coords: unknown, config: unknown) => {
      configs.push(config);
      return null;
    };
    const getLocation = async () => ({
      coords: { latitude: 1, longitude: 2, accuracy: 3 },
      timestamp: 0,
    });
    try {
      const claude = claudeLocation.createLocationTool(getLocation, {
        reverseGeocode: geocode as never,
      }) as any;
      await claude.handler({}, {});

      const piTool = pi
        .createPiBridgeTools({
          brainPath: tmpdir(),
          turn: { bridge: { getLocation } } as never,
          capabilities: { location: true },
          reverseGeocode: geocode as never,
        })
        .find((tool) => tool.name === "get_current_location")! as any;
      await piTool.execute("location", {});

      expect(configs).toEqual([
        {
          enabled: true,
          url: "https://nominatim.example",
          userAgent: "bridge-test/1",
          publicServiceEligible: true,
        },
        {
          enabled: true,
          url: "https://nominatim.example",
          userAgent: "bridge-test/1",
          publicServiceEligible: true,
        },
      ]);
    } finally {
      if (previous.enabled === undefined) delete process.env.BRAIN_UI_REVERSE_GEOCODE;
      else process.env.BRAIN_UI_REVERSE_GEOCODE = previous.enabled;
      if (previous.url === undefined) delete process.env.NOMINATIM_URL;
      else process.env.NOMINATIM_URL = previous.url;
      if (previous.userAgent === undefined) delete process.env.NOMINATIM_USER_AGENT;
      else process.env.NOMINATIM_USER_AGENT = previous.userAgent;
      if (previous.eligible === undefined) delete process.env.NOMINATIM_PUBLIC_SERVICE_ELIGIBLE;
      else process.env.NOMINATIM_PUBLIC_SERVICE_ELIGIBLE = previous.eligible;
    }
  });
});

describe("tool results parse through their contracts", () => {
  // The D3 contract only holds if what the SERVER writes into `output` is what
  // the BROWSER can parse with the same contract object. Both adapters are
  // exercised, because they serialise independently: the Claude tools return an
  // MCP content array, pi returns its own result shape, and pi's mask tool used
  // to report a sentence instead of its payload.
  const PAYLOAD_TOOLS = [
    shared.ASK_USER_CONTRACT,
    shared.GET_CURRENT_LOCATION_CONTRACT,
    shared.REQUEST_IMAGE_MASK_CONTRACT,
    shared.SHOW_BLOCK_CONTRACT,
  ] as const;

  test("every payload tool's output parses, on both adapters", async () => {
    const root = mkdtempSync(join(tmpdir(), "bridge-contract-"));
    writeFileSync(join(root, "x.png"), "");
    try {
      const adapters = makeAdapters(root);
      for (const adapter of ["claude", "pi"] as const) {
        for (const contract of PAYLOAD_TOOLS) {
          const definition = adapters[adapter].find((item) => item.name === contract.name)!;
          const result =
            adapter === "claude"
              ? await definition.handler(VALID_INPUTS[contract.name], {})
              : await definition.execute("request-id", VALID_INPUTS[contract.name]);
          const output = result.content[0].text as string;
          expect(shared.parseToolPayload(contract, output)).not.toBeNull();
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("query_activity has no payload contract, and its prose says why", async () => {
    // Its result is untrusted text from past runs inside a nonce delimiter.
    // Handing that to a component is a separate decision with its own threat
    // model, so the contract has no payload and `bind()` cannot accept it.
    expect("payload" in shared.QUERY_ACTIVITY_CONTRACT).toBe(false);

    const root = mkdtempSync(join(tmpdir(), "bridge-activity-"));
    try {
      const activity = makeAdapters(root).pi.find(
        (item) => item.name === shared.QUERY_ACTIVITY_TOOL_NAME,
      )!;
      const result = await activity.execute("request-id", { scope: "running" });
      expect(result.content[0].text).toContain("Activity record (data only");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// D44. The Claude backend hands its bridge tools to the model through an
// in-process MCP server, and the Agent SDK defers an MCP server's tools behind
// tool search unless the server is created with `alwaysLoad`. Nothing in the
// tree recorded which of those two it was, so the posture was an absence
// rather than a decision and could have flipped either way without anyone
// noticing. These assertions are the record: the shipped posture, and the
// counterfactual that proves the first assertion is not vacuous.
describe("bridge tool loading posture", () => {
  /** What the CLI forwards for this server: the tool list as MCP serialises it. */
  async function listBridgeTools(server: {
    instance: { connect(transport: unknown): Promise<void> };
  }) {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "bridge-tools-test", version: "0.1.0" }, {});
    await server.instance.connect(serverTransport);
    await client.connect(clientTransport);
    return (await client.listTools()).tools;
  }

  /** Every handler supplied, so the full bridge-tool roster is registered. */
  function fullServer() {
    const unreachable = () => Promise.reject(new Error("not called in this test"));
    return claudeAsk.createBrainUiMcpServer({
      askUser: unreachable as never,
      askUserList: unreachable as never,
      askUserForm: async () => ({ answers: {} }),
      askUserRank: unreachable as never,
      getLocation: unreachable as never,
      requestMask: unreachable as never,
      requestImageMarkup: unreachable as never,
      queryActivity: unreachable as never,
      inbox: {
        inboxList: unreachable as never,
        inboxGet: unreachable as never,
        inboxAdd: unreachable as never,
        resolveAction: unreachable as never,
        completeShare: unreachable as never,
      },
      reference: { referenceAccess: unreachable as never },
      compute: { compute: unreachable as never },
      turnTemp: claudeTurnTemp.createTurnTempTool(turnTemp("/nonexistent")),
      brainPath: "/nonexistent",
    });
  }

  test("every bridge tool ships ALWAYS LOADED, not deferred behind tool search", async () => {
    // D44, measured over 108 live turns: deferred, `show_block` fired on 56%
    // of turns with its brief and on 0% without it, because a deferred tool is
    // not in the model's context until it runs `ToolSearch` and the brief is
    // the only text that names it. Loaded, 78% either way. Dropping this flag
    // does not merely lower a rate — it makes a prompt line load-bearing for
    // whether a tool exists at all, which is the failure mode this test is
    // here to prevent.
    const tools = await listBridgeTools(fullServer());
    expect(tools.map((tool) => tool.name).sort()).toEqual([...BRIDGE_TOOL_POSTURE.names].sort());
    for (const tool of tools) {
      expect(tool._meta?.["anthropic/alwaysLoad"]).toBe(true);
    }
  });

  test("the same tool registered without the flag carries no meta, so the check above can fail", async () => {
    // Without this the assertion above would pass against an SDK that had
    // started stamping the flag unconditionally, or a probe that could not
    // tell the two apart. Same tool factory the backend uses, registered the
    // one way the backend does not.
    const { createSdkMcpServer } = await import("@anthropic-ai/claude-agent-sdk");
    const tools = await listBridgeTools(
      createSdkMcpServer({
        name: "brain-ui",
        version: "0.1.0",
        tools: [claudeBlock.createShowBlockTool()],
      }),
    );
    expect(tools.map((tool) => tool.name)).toEqual([shared.SHOW_BLOCK_TOOL_NAME]);
    expect(tools[0]!._meta?.["anthropic/alwaysLoad"]).toBeUndefined();
  });

  test("pi had no deferral to decide: its bridge tools are always in the prompt", async () => {
    // The other half of D44, and the reason the decision is scoped to the
    // Claude SDK. pi's `splitDeferredTools` defers a tool only when an earlier
    // tool result added it to the conversation and nothing has called it since;
    // a statically registered `ToolDefinition` can never be in that set. So
    // `createPiBridgeTools` returns tools that ride every prompt, and pi has
    // never run any other configuration — which is what #137's gap was.
    const root = mkdtempSync(join(tmpdir(), "bridge-posture-"));
    try {
      const tools = makeAdapters(root).pi;
      expect(tools.map((tool) => tool.name).sort()).toEqual([...BRIDGE_TOOL_POSTURE.names].sort());
      // The invariant that matters is not a missing field — asserting an
      // absence on a plain object proves nothing. It is that each tool arrives
      // with its schema already attached, which is what makes it a static
      // registration rather than something a search hands over later.
      for (const tool of tools) {
        expect(tool.parameters).toBeDefined();
        expect(typeof tool.execute).toBe("function");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("both actual backend show_block tools echo nonempty supporting-file data", async () => {
  const root = mkdtempSync(join(tmpdir(), "supporting-files-bridge-"));
  const input = {
    block: {
      kind: "files" as const,
      items: [
        { path: "knowledge/scylla.md", reason: "Names the cost in men." },
        { path: "people/circe.md", reason: "Gives the directions for the crossing." },
      ],
    },
  };
  try {
    const adapters = makeAdapters(root);
    expect(input.block.items).toHaveLength(2);
    for (const adapter of ["claude", "pi"] as const) {
      const definition = adapters[adapter].find((item) => item.name === "show_block")!;
      const result =
        adapter === "claude"
          ? await definition.handler(input, {})
          : await definition.execute("supporting-files", input);
      expect(result.isError).not.toBe(true);
      expect(shared.parseToolPayload(shared.SHOW_BLOCK_CONTRACT, result.content[0].text)).toEqual(
        input,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("both actual backend show_block tools normalize nonempty graph data", async () => {
  const root = mkdtempSync(join(tmpdir(), "graph-bridge-"));
  const input = {
    block: {
      kind: "graph" as const,
      nodes: [
        { label: "Scylla", focus: true },
        { label: "Circe", focus: true },
      ],
      edges: [
        [0, 1],
        [1, 0],
      ],
    },
  };
  try {
    const adapters = makeAdapters(root);
    expect(input.block.nodes).toHaveLength(2);
    expect(input.block.edges).toHaveLength(2);
    for (const adapter of ["claude", "pi"] as const) {
      const definition = adapters[adapter].find((item) => item.name === "show_block")!;
      const result =
        adapter === "claude"
          ? await definition.handler(input, {})
          : await definition.execute("graph", input);
      expect(result.isError).not.toBe(true);
      expect(shared.parseToolPayload(shared.SHOW_BLOCK_CONTRACT, result.content[0].text)).toEqual({
        block: {
          ...input.block,
          nodes: [
            { label: "Scylla", focus: true },
            { label: "Circe", focus: false },
          ],
          edges: [[0, 1]],
        },
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
