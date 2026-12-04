import { createFixtureWorkerStartupView } from "../../packages/host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { replaceNativeStartupAcquisitionForFixture } from "../../packages/ui-server/tests/helpers/fixture-native-startup.js";
const restoreNativeInputs = replaceNativeStartupAcquisitionForFixture();
process.on("exit", restoreNativeInputs);
/**
 * Real Claude worker spawns, each with its private size-limited runtime-state
 * tmpfs (#1625). The caller runs this in a private mount namespace with
 * Docker's default 64 MiB `/dev/shm`, which the workers must no longer use.
 * Drives the actual worker spawn, launcher and admission ledger and prints one
 * JSON receipt.
 */
import { mkdirSync, readdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { WorkerStateLimits } from "@schlessera/brain-host-runtime/internal";
import { createWorkerSpawn } from "../../packages/ui-backend-claude/src/worker-spawn.js";
import { processStateLedger } from "../../packages/host-runtime/src/server/worker-state-budget.js";

const [scenario, root] = process.argv.slice(2) as [string, string];
const MiB = 1024 * 1024;
const TROY = "11111111-1111-4111-8111-111111111111";
const ITHACA = "22222222-2222-4222-8222-222222222222";
const AEAEA = "33333333-3333-4333-8333-333333333333";
const OGYGIA = "44444444-4444-4444-8444-444444444444";
const VOYAGE = "55555555-5555-4555-8555-555555555555";
const brain = join(root, "brain"), config = join(root, "claude");
mkdirSync(brain); mkdirSync(config);
const projectName = brain.replace(/[^a-zA-Z0-9]/g, "-");
const project = join(config, "projects", projectName);
mkdirSync(project, { recursive: true });
writeFileSync(join(config, "settings.json"), "{}");
const session = (id: string, mib: number) => writeFileSync(join(project, `${id}.jsonl`), "{\"type\":\"user\"}\n".repeat(Math.floor(mib * MiB / 16)));
const shm = () => { const s = statfsSync("/dev/shm"); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; };
const shmBefore = shm().free;

const DEFAULT: WorkerStateLimits = { allowanceBytes: 64 * MiB, budgetBytes: 192 * MiB };
/** A failure the spawn names; absent where it names none. */
const failureOf = (worker: { failure(): { errorClass: string } | undefined }) => worker.failure();

/** One worker turn: a shell standing in for the runtime, with the runtime's own `--resume` argv. */
function turn(script: string, resume?: string, limits = DEFAULT, turnTempLimits?: WorkerStateLimits) {
  const view = createFixtureWorkerStartupView(brain);
  const worker = createWorkerSpawn(brain, {}, new AbortController().signal, undefined, undefined, undefined, undefined,
    { limits, ...(turnTempLimits ? { turnTempLimits } : {}) }, undefined, undefined, view);
  // A refusal before launch reaches the SDK as the process's error event: the
  // probe and launch run behind the deferred spawn (#2790), so a turn is
  // refused only once its outcome has settled.
  let child: SpawnedProcess | undefined, refused: string | undefined;
  try {
    child = worker.spawn({ command: "/bin/sh", args: ["-c", script, "sh", ...(resume ? [`--resume=${resume}`] : [])],
      cwd: brain, env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: config }, signal: new AbortController().signal });
  } catch (error) { view.cleanup(); refused = error instanceof Error ? error.message : String(error); }
  let out = "";
  const exited = new Promise<{ code: number | null; signal: string | null }>(done => {
    if (!child) return done({ code: null, signal: null });
    child.on("exit", (code: number | null, signal: string | null) => done({ code, signal }));
    // Launcher failures report an error; copy-out refusals retain the exit and name a failure.
    child.on("error", (error: Error) => { refused ??= error.message; done({ code: null, signal: "worker error" }); });
  });
  let held!: () => void;
  const holding = new Promise<void>(resolve => { held = resolve; });
  const drained = new Promise<void>(done => {
    if (!child) return done();
    child.stdout.on("data", (data: Buffer) => {
      out += data.toString();
      if (out.includes("waiting-for-release\n")) held();
    });
    child.stdout.on("end", done); child.stdout.on("close", done);
  });
  return { worker, get refused() { return refused; },
    ready: () => Promise.race([holding, exited.then(() => { throw new Error(`Worker exited before its release gate: ${out}`); })]),
    release: () => child?.stdin.end("release\n"),
    async settle() { const exit = await exited; await drained; await worker.finish().catch(() => {}); await view.cleanup(); return { exit, out: out.replaceAll("waiting-for-release\n", "").trim(), failure: failureOf(worker) }; } };
}
const append = (id: string, line: string) => `printf '%s\\n' '${line}' >> "$CLAUDE_CONFIG_DIR/projects/${projectName}/${id}.jsonl"`;
// Shell builtins keep the turn alive until the parent records its observation.
const hold = 'echo waiting-for-release; IFS= read -r release && [ "$release" = release ]';
const tail = (id: string) => readFileSync(join(project, `${id}.jsonl`), "utf8").trimEnd().split("\n").at(-1);
const mount = 'stat -f -c "%T %b" "$CLAUDE_CONFIG_DIR"';

const receipt: Record<string, unknown> = { scenario, shmTotal: shm().total };
if (scenario === "contend") {
  // An explicit budget of one allowance: fewer workers than the session cap.
  const one: WorkerStateLimits = { allowanceBytes: 64 * MiB, budgetBytes: 64 * MiB };
  session(TROY, 30); session(ITHACA, 30);
  const first = turn(`${append(TROY, "{\"text\":\"The horse is inside the walls\"}")}; ${hold}`, TROY, one);
  await first.ready();
  const second = turn(append(ITHACA, "{\"text\":\"Home at last\"}"), ITHACA, one);
  const secondSettled = await second.settle();
  receipt.secondRefused = second.refused; receipt.secondClass = secondSettled.failure?.errorClass;
  receipt.heldDuringFirst = processStateLedger().held;
  first.release();
  receipt.first = await first.settle();
  const again = turn(append(ITHACA, "{\"text\":\"Home at last\"}"), ITHACA, one);
  receipt.again = await again.settle();
  receipt.againRefused = again.refused ?? null;
  receipt.tails = [tail(TROY), tail(ITHACA)];
} else if (scenario === "fit") {
  // Two 30 MiB conversations at once: impossible on a shared 64 MiB /dev/shm.
  session(AEAEA, 30); session(OGYGIA, 30);
  const a = turn(`${mount}; ${append(AEAEA, "{\"text\":\"Circe\"}")}; ${hold}`, AEAEA);
  const b = turn(`${mount}; ${append(OGYGIA, "{\"text\":\"Calypso\"}")}; ${hold}`, OGYGIA);
  await Promise.all([a.ready(), b.ready()]);
  receipt.refused = [a.refused ?? null, b.refused ?? null];
  receipt.held = processStateLedger().held;
  a.release(); b.release();
  receipt.results = await Promise.all([a.settle(), b.settle()]);
  receipt.tails = [tail(AEAEA), tail(OGYGIA)];
} else if (scenario === "grow") {
  session(TROY, 30);
  // Holds a 30 MiB conversation while the other turn grows.
  const holder = turn(`${hold}; ${append(TROY, "{\"text\":\"Still at Troy\"}")}`, TROY);
  await holder.ready();
  // A new conversation that grows 4 MiB at a time, far past its allowance.
  const grower = turn(`d="$CLAUDE_CONFIG_DIR/projects/${projectName}"; mkdir -p "$d"; i=0; while [ $i -lt 30 ]; do head -c ${4 * MiB} /dev/zero >> "$d/${VOYAGE}.jsonl" 2>/dev/null || { echo full-at-$i; break; }; i=$((i+1)); done`);
  receipt.grower = await grower.settle();
  holder.release();
  receipt.holder = await holder.settle();
  receipt.holderTail = tail(TROY);
  receipt.grownSaved = readFileSync(join(project, `${VOYAGE}.jsonl`)).length;
} else if (scenario === "override") {
  // An 8 MiB allowance: the actual mount, the size refusal and the copy bound all follow it.
  const small: WorkerStateLimits = { allowanceBytes: 8 * MiB, budgetBytes: 16 * MiB };
  session(TROY, 10); session(ITHACA, 4);
  const tooLarge = turn(append(TROY, "{\"text\":\"never\"}"), TROY, small);
  const tooLargeSettled = await tooLarge.settle();
  receipt.tooLargeRefused = tooLarge.refused;
  receipt.tooLargeClass = tooLargeSettled.failure?.errorClass ?? null;
  const fits = turn(`${mount}; head -c ${8 * MiB} /dev/zero > "$CLAUDE_CONFIG_DIR/flood" 2>/dev/null; echo flood=$?`, ITHACA, small);
  receipt.fits = await fits.settle();
} else if (scenario === "planted") {
  // The worker plants links in its own runtime state while it runs. The
  // server copies out only after its namespace is gone, and refuses them.
  const victim = join(root, "victim.txt");
  writeFileSync(victim, "Penelope's loom\n");
  const plants: Record<string, string> = {
    symlink: `ln -s "${victim}" "$d/${VOYAGE}.jsonl"`,
    hardlink: `printf x > "$d/a.jsonl"; ln "$d/a.jsonl" "$d/${VOYAGE}.jsonl"`,
    "symlinked directory": `ln -s "${project}" "$d/${VOYAGE}"`,
    // A regular transcript first, swapped for a link by a background process before the worker exits.
    "late swap": `exec 3<&0; printf '{}\\n' > "$d/${VOYAGE}.jsonl"; (${hold}; rm "$d/${VOYAGE}.jsonl"; ln -s "${victim}" "$d/${VOYAGE}.jsonl") <&3 & wait`,
  };
  const outcomes: Record<string, unknown> = {};
  for (const [name, plant] of Object.entries(plants)) {
    const t = turn(`d="$CLAUDE_CONFIG_DIR/projects/${projectName}"; mkdir -p "$d"; ${plant}; echo planted`);
    if (name === "late swap") { await t.ready(); t.release(); }
    let error: string | null = null;
    const settled = await t.settle();
    await t.worker.finish().catch(e => { error = e instanceof Error ? e.message : String(e); });
    outcomes[name] = { ...settled, error, savedEntries: readdirSync(project).sort() };
  }
  // Full and planted: the exhaustion is named, and its message does not claim a refused copy-out kept anything.
  const both = turn(`d="$CLAUDE_CONFIG_DIR/projects/${projectName}"; mkdir -p "$d"; ln -s "${victim}" "$d/${VOYAGE}.jsonl"; head -c ${70 * MiB} /dev/zero > "$CLAUDE_CONFIG_DIR/flood" 2>/dev/null; echo planted`);
  const bothSettled = await both.settle();
  outcomes["full and planted"] = { ...bothSettled, savedEntries: readdirSync(project).sort(),
    error: await both.worker.finish().then(() => null, e => e instanceof Error ? e.message : String(e)) };
  receipt.outcomes = outcomes;
  receipt.victim = readFileSync(victim, "utf8");
} else if (scenario === "turn-temp") {
  // Turn temp (#1703): each worker's /tmp is a private tmpfs of its own
  // allowance, admitted in the same ledger as runtime state.
  const one: WorkerStateLimits = { allowanceBytes: 8 * MiB, budgetBytes: 8 * MiB };
  session(TROY, 1); session(ITHACA, 1);
  const flood = 'stat -f -c "%T %b %S" /tmp; dd if=/dev/zero of=/tmp/flood bs=1M count=32; echo "dd=$?"; '
    + `stat -f -c "free=%a" /tmp; ${append(TROY, "{\"text\":\"Scylla\"}")}; ${hold}`;
  const first = turn(flood, TROY, DEFAULT, one);
  await first.ready();
  receipt.turnTempHeldDuringFirst = processStateLedger().turnTempHeld;
  receipt.stateHeldDuringFirst = processStateLedger().held;
  const second = turn(append(ITHACA, "{\"text\":\"Charybdis\"}"), ITHACA, DEFAULT, one);
  const secondSettled = await second.settle();
  receipt.secondRefused = second.refused ?? null; receipt.secondClass = secondSettled.failure?.errorClass ?? null;
  // A refusal holds nothing, runtime state included.
  receipt.heldAfterRefusal = { state: processStateLedger().held, turnTemp: processStateLedger().turnTempHeld };
  first.release();
  receipt.first = await first.settle();
  const again = turn(append(ITHACA, "{\"text\":\"Charybdis\"}"), ITHACA, DEFAULT, one);
  receipt.again = await again.settle();
  receipt.againRefused = again.refused ?? null;
  receipt.tails = [tail(TROY), tail(ITHACA)];
} else if (scenario === "crash") {
  // The test kills this server process mid-turn; the worker must not outlive it.
  session(TROY, 4);
  const marker = process.argv[4]!;
  turn(`echo ready; sleep 30 # ${marker}`, TROY);
  console.log(JSON.stringify({ scenario, ready: true }));
  await Bun.sleep(60_000);
}
receipt.heldAfter = processStateLedger().held + processStateLedger().turnTempHeld;
receipt.shmUnchanged = shm().free === shmBefore;
receipt.shmLeftover = readdirSync("/dev/shm").filter(name => name.startsWith("brain-claude-state-")).length;
console.log(JSON.stringify(receipt));
