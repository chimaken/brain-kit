/**
 * First-party egress measurement (#1665). Runs inside the caller's private
 * network namespace, whose /etc/hosts names the fixture origin and whose /run
 * holds a host socket. Every upstream is a loopback fixture in that namespace;
 * no provider, registry or public host is reachable.
 *
 * Usage: bun egress-first-party-paths.ts <root> [chromium]
 */
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, Socket, type Server } from "node:net";
import { join, normalize, resolve } from "node:path";
import { startEgressProxy, type EgressRecord } from "../../packages/host-runtime/src/server/egress-proxy.js";
import type { WorkerSandbox } from "../../packages/host-runtime/src/server/worker-sandbox.js";
import { HOST_MASKS } from "../../packages/host-runtime/src/server/worker-launcher.js";
import { launchFixtureAgentWorker } from "../../packages/host-runtime/tests/helpers/worker-startup-view-fixture.js";

export const ORIGIN_HOST = "ithaca.odysseus.test";
export const HOST_RUN_SOCKET = "/run/odysseus-host.sock";

const [root, chromium] = process.argv.slice(2) as [string, string | undefined];
const ROOT = resolve(import.meta.dir, "../..");
const BRAIN_CLI = join(ROOT, "packages/core/src/cli/brain.ts");
const gitBin = "/usr/bin/git", ssh = "/usr/bin/ssh", sshd = "/usr/sbin/sshd";
const brain = join(root, "brain"), keys = join(root, "keys"), repository = join(root, "voyage.git");
for (const path of [brain, keys]) mkdirSync(path, { recursive: true, mode: 0o700 });

async function runAsync(argv: string[], options: { cwd?: string; env?: Record<string, string> } = {}): Promise<string> {
  const child = Bun.spawn(argv, { cwd: options.cwd, env: { PATH: "/usr/bin:/bin", HOME: root, ...options.env }, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${stderr}`);
  return stdout;
}

// Fixture CA-signed origin certificate, bare Git repository, and loopback sshd
// are independent: prepare all three concurrently.
const ca = join(keys, "ca.pem"), caKey = join(keys, "ca-key.pem");
const cert = join(keys, "origin.pem"), certKey = join(keys, "origin-key.pem"), csr = join(keys, "origin.csr");
const workerCa = join(brain, "fixture-ca.pem");
const seed = join(root, "seed");
const identity = { GIT_AUTHOR_NAME: "Odysseus", GIT_AUTHOR_EMAIL: "odysseus@example.invalid",
  GIT_COMMITTER_NAME: "Odysseus", GIT_COMMITTER_EMAIL: "odysseus@example.invalid", GIT_AUTHOR_DATE: "2026-07-12T09:00:00Z",
  GIT_COMMITTER_DATE: "2026-07-12T09:00:00Z" };
const hostKey = join(keys, "ssh-host"), userKey = join(keys, "ssh-user");
const workerKey = join(brain, "fixture-ssh-key");

const [, , { sshPort, daemon, sshUser }] = await Promise.all([
  (async () => {
    await Promise.all([
      runAsync(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Odysseus fixture CA",
        "-keyout", caKey, "-out", ca]),
      runAsync(["/usr/bin/openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${ORIGIN_HOST}`, "-keyout", certKey, "-out", csr]),
    ]);
    writeFileSync(join(keys, "san.ext"), `subjectAltName=DNS:${ORIGIN_HOST}\n`);
    await runAsync(["/usr/bin/openssl", "x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-CAcreateserial", "-days", "1",
      "-extfile", join(keys, "san.ext"), "-out", cert]);
    // The worker reads only the public CA certificate, through the brain.
    writeFileSync(workerCa, readFileSync(ca));
  })(),
  (async () => {
    await runAsync([gitBin, "init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "ithaca.md"), "Odysseus charts the return to Ithaca.\n");
    await runAsync([gitBin, "-C", seed, "add", "ithaca.md"]);
    await runAsync([gitBin, "-C", seed, "commit", "-qm", "Chart the return"], { env: identity });
    await runAsync([gitBin, "clone", "-q", "--bare", seed, repository]);
    await runAsync([gitBin, "-C", repository, "update-server-info"]);
  })(),
  (async () => {
    const [, , port, user] = await Promise.all([
      runAsync(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", hostKey]),
      runAsync(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "odysseus", "-f", userKey]),
      new Promise<number>(done => { const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number }; probe.close(() => done(port)); }); }),
      runAsync(["/usr/bin/id", "-un"]).then(s => s.trim()),
    ]);
    writeFileSync(join(keys, "authorized_keys"), readFileSync(`${userKey}.pub`));
    writeFileSync(workerKey, readFileSync(userKey), { mode: 0o600 });
    writeFileSync(join(keys, "sshd_config"), [
      `Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${hostKey}`, `AuthorizedKeysFile ${join(keys, "authorized_keys")}`,
      `PidFile ${join(keys, "sshd.pid")}`, "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM no",
      "StrictModes no", "PubkeyAuthentication yes", "AllowTcpForwarding no", "X11Forwarding no", "PermitTTY no",
      `SetEnv PATH=/usr/bin:/bin`, "",
    ].join("\n"));
    const proc = Bun.spawn([sshd, "-D", "-e", "-f", join(keys, "sshd_config")], { stdout: "ignore", stderr: "pipe" });
    const daemonErrors = new Response(proc.stderr).text();
    for (let attempt = 0; ; attempt++) {
      const ready = await new Promise<boolean>(done => {
        const socket = connect({ host: "127.0.0.1", port });
        socket.once("connect", () => { socket.destroy(); done(true); }); socket.once("error", () => done(false));
      });
      if (ready) break;
      if (attempt > 100 || proc.exitCode !== null) throw new Error(`sshd did not start: ${await daemonErrors}`);
      await Bun.sleep(50);
    }
    return { sshPort: port, daemon: proc, sshUser: user };
  })(),
]);

// One TLS origin: Git dumb HTTP, a page for Chromium and the Gemini embedding routes.
const calls: string[] = [];
const origin = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert: readFileSync(cert), key: readFileSync(certKey) },
  async fetch(request) {
    const path = new URL(request.url).pathname;
    calls.push(`${request.method} ${path}`);
    if (path === "/voyage") return new Response("<html><body><p id=voyage>Odysseus reaches Ithaca</p></body></html>",
      { headers: { "content-type": "text/html" } });
    if (path.startsWith("/voyage.git/")) {
      const file = normalize(join(repository, path.slice("/voyage.git/".length)));
      if (!file.startsWith(`${repository}/`)) return new Response("outside", { status: 404 });
      try { if (statSync(file).isFile()) return new Response(Bun.file(file)); } catch { /* absent */ }
      return new Response("absent", { status: 404 });
    }
    const body = request.method === "POST" ? await request.json() as { requests?: unknown[] } : {};
    if (path.endsWith(":batchEmbedContents")) {
      return Response.json({ embeddings: (body.requests ?? []).map(() => ({ values: Array(16).fill(0.25) })) });
    }
    if (path.endsWith(":embedContent")) return Response.json({ embedding: { values: Array(16).fill(0.25) } });
    return new Response("Unexpected fixture route", { status: 404 });
  } });

// Host sockets a worker must not reach: one under /run, one under a home.
let hostConnections = 0;
const listen = (path: string, count = true) => new Promise<Server>(done => {
  const server = createServer(socket => { if (count) hostConnections++; socket.on("error", () => {}); socket.end("host bytes"); });
  server.listen(path, () => done(server));
});
const hostSockets = [await listen(HOST_RUN_SOCKET), await listen(join(root, "host-home.sock"))];

const sandbox = (profile: "governed" | "strict"): WorkerSandbox => ({ brain, restricted: false, profile, areas: [], scratchAliasesRemoved: [],
  ...(profile === "governed" ? { protection: { paths: [], ancestors: [] } } : {}) });
const baseEnv = { PATH: "/usr/bin:/bin", HOME: "/tmp/odysseus", LANG: "C.UTF-8" };

// Match the process-wide 3-session worker state ledger budget.
const MAX_CONCURRENT_WORKERS = 3;
let activeWorkers = 0;
const workerWaiters: Array<() => void> = [];
async function withWorkerSlot<T>(body: () => Promise<T>): Promise<T> {
  if (activeWorkers >= MAX_CONCURRENT_WORKERS) {
    await new Promise<void>(resolve => workerWaiters.push(resolve));
  }
  activeWorkers++;
  try { return await body(); }
  finally {
    activeWorkers--;
    workerWaiters.shift()?.();
  }
}

async function worker(name: string, command: string[], options: { env?: Record<string, string>; profile?: "governed" | "strict" } = {}) {
  return withWorkerSlot(async () => {
    const records: EgressRecord[] = [];
    // Chromium's background services may request public hosts independently of
    // the page. Only the owned fixture origin is admissible in this measurement.
    const proxy = await startEgressProxy({ mode: "allowlist", allow: [ORIGIN_HOST], deny: [], outwardHosts: [],
      maxBytes: 256 * 1024 * 1024, observe: record => records.push(record) });
    // The turn runner links its inference relay socket beside the proxy socket.
    const relay = await listen(join(proxy.dir, "inference.sock"), false);
    const started = performance.now();
    try {
      const launched = launchFixtureAgentWorker({ brainPath: brain, command, env: { ...baseEnv, ...options.env },
        sandbox: sandbox(options.profile ?? "governed"), egress: { proxyDir: proxy.dir }, turnTempBytes: 256 * 1024 * 1024 });
      try {
        launched.stdin.end();
        const [exit, stdout, stderr] = await Promise.all([launched.exited, new Response(launched.stdout as never).text(),
          new Response(launched.stderr as never).text()]);
        return { name, exit, stdout, stderr: stderr.slice(-4000), seconds: (performance.now() - started) / 1000,
          records: records.map(({ method, host, port, bytes, outcome, accounting }) => ({ method, host, port, bytes, outcome, accounting })) };
      } finally { launched.turnTemp?.close(); }
    } finally {
      relay.close();
      proxy.stop();
    }
  });
}

const originPort = origin.port;
const page = `https://${ORIGIN_HOST}:${originPort}/voyage`;
const results: Record<string, Awaited<ReturnType<typeof worker>>> = {};
// Keep the fictional authority in TLS and CONNECT records, but give the host
// transport concrete loopback addresses before the offline guard sees them.
// Only these two owned listeners are mapped; all other destinations still
// pass through the saved guarded method. The namespace also has no route out.
const connectDescriptor = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")!;
Object.defineProperty(Socket.prototype, "connect", { ...connectDescriptor, value: function (this: Socket, ...args: unknown[]) {
  const values = Array.isArray(args[0]) ? args[0] : args;
  const options = values[0] as { host?: string; port?: number } | undefined;
  if (options?.host === ORIGIN_HOST && (options.port === originPort || options.port === sshPort)) {
    args = [{ ...options, host: "127.0.0.1" }, ...values.slice(1)];
  }
  return Reflect.apply(connectDescriptor.value, this, args);
} });
try {
  // The real CLI's Gemini embedding provider, with its native endpoint override.
  symlinkSync(join(ROOT, "node_modules"), join(brain, "node_modules"));
  mkdirSync(join(brain, "notes"));
  writeFileSync(join(brain, "notes/ithaca.md"), "---\ntype: note\ntitle: Ithaca harbour\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n"
    + "Odysseus checks the harbour at Ithaca.\n");
  writeFileSync(join(brain, "brain.config.json"), JSON.stringify({ embeddings: { provider: "gemini", dimensions: 16, apiKeyEnv: "ODYSSEUS_PROVIDER_KEY" } }));

  const egressTasks: Array<Promise<void>> = [
    worker("curl", ["/usr/bin/curl", "--silent", "--show-error", "--fail", "--max-time", "20", "--cacert", workerCa, page])
      .then(row => { results.curl = row; }),
    worker("git-https", ["/bin/sh", "-c",
      `${gitBin} -c http.sslCAInfo=${workerCa} clone -q https://${ORIGIN_HOST}:${origin.port}/voyage.git /tmp/https-clone && cat /tmp/https-clone/ithaca.md`])
      .then(row => { results.gitHttps = row; }),
    worker("git-ssh", ["/bin/sh", "-c", [
      "mkdir -p \"$HOME/.ssh\"", `cp ${workerKey} "$HOME/.ssh/id_ed25519"`, "chmod 700 \"$HOME/.ssh\"", "chmod 600 \"$HOME/.ssh/id_ed25519\"",
      // OpenSSH reads ~/.ssh from the passwd home, which the worker masks; options and key are explicit.
      `GIT_SSH_COMMAND="$GIT_SSH_COMMAND -F /dev/null -i $HOME/.ssh/id_ed25519 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR" ${gitBin} clone -q ssh://${sshUser}@${ORIGIN_HOST}:${sshPort}${repository} /tmp/ssh-clone`,
      "cat /tmp/ssh-clone/ithaca.md"].join(" && ")])
      .then(row => { results.gitSsh = row; }),
    worker("brain-provider", [process.execPath, BRAIN_CLI, "index", "--embeddings", "--json"], { env: {
      BRAIN_ROOT: brain, BUN_OPTIONS: "--no-env-file", ODYSSEUS_PROVIDER_KEY: "odysseus-fixture-key",
      GOOGLE_GEMINI_BASE_URL: `https://${ORIGIN_HOST}:${origin.port}`, GOOGLE_GENAI_USE_VERTEXAI: "false",
      GOOGLE_GENAI_USE_ENTERPRISE: "false", NODE_EXTRA_CA_CERTS: workerCa } })
      .then(row => { results.brainProvider = row; }),
  ];
  if (chromium) {
    // Chromium has no fixture CA store here; certificate checks are not what this row measures.
    egressTasks.push(
      worker("chromium", [chromium, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
        "--ignore-certificate-errors", "--user-data-dir=/tmp/odysseus/chromium", "--dump-dom", page])
        .then(row => { results.chromium = row; }),
    );
  }
  await Promise.all(egressTasks);

  // Every visible socket, from inside each profile's worker.
  // Reachability first, then every mask root completely (each is a small
  // empty tmpfs plus runtime binds), then the rest of the visible filesystem
  // under a deadline, for sockets outside the masks. Use dirent d_type from
  // readdir and only lstat untyped entries and mount points from mountinfo
  // (#2745), reading up to 32 directories concurrently.
  const walk = `
    const { promises: fsp, readFileSync, realpathSync } = require("node:fs");
    const net = require("node:net");
    const reach = path => new Promise(done => { const socket = net.connect(path);
      socket.once("connect", () => { socket.destroy(); done(true); }); socket.once("error", error => done(error.code)); });
    const result = { run: await reach(${JSON.stringify(HOST_RUN_SOCKET)}), home: await reach(${JSON.stringify(join(root, "host-home.sock"))}) };
    const roots = [...new Set(${JSON.stringify(HOST_MASKS)}.flatMap(path => { try { return [realpathSync(path)]; } catch { return []; } }))];
    const points = new Set(readFileSync("/proc/self/mountinfo", "utf8").trim().split("\\n")
      .map(line => line.split(" ")[4].replace(/\\\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))));
    const typed = entry => entry.isFile() || entry.isDirectory() || entry.isSymbolicLink() || entry.isSocket()
      || entry.isFIFO() || entry.isCharacterDevice() || entry.isBlockDevice();
    const deadline = Date.now() + 60000;
    let complete = true;
    const walkFrom = async (startRoots, into, skip, bounded) => {
      const queue = [...startRoots];
      let active = 0;
      const read = async (path) => {
        if (bounded && Date.now() > deadline) { complete = false; return; }
        let entries; try { entries = await fsp.readdir(path, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (bounded && Date.now() > deadline) { complete = false; return; }
          const child = path === "/" ? "/" + entry.name : path + "/" + entry.name;
          if (skip(child)) continue;
          let kind = entry;
          if (!typed(entry) || points.has(child)) {
            try { kind = await fsp.lstat(child); } catch { continue; }
          }
          if (kind.isSocket()) into.push(child);
          else if (kind.isDirectory()) queue.push(child);
        }
      };
      await new Promise((done, fail) => {
        const pump = () => {
          if (bounded && Date.now() > deadline) { complete = false; queue.length = 0; }
          if (queue.length === 0 && active === 0) return done();
          while (active < 32 && queue.length > 0) { active++; read(queue.pop()).then(() => { active--; pump(); }, fail); }
        };
        pump();
      });
    };
    result.masked = [];
    await walkFrom(roots, result.masked, () => false, false);
    result.outside = [];
    await walkFrom(["/"], result.outside, child => child === "/proc" || child === "/sys" || roots.includes(child), true);
    result.complete = complete;
    // Connect and close at once: reachability only, no bytes to a host service.
    result.reachable = {};
    await Promise.all(result.outside.map(async path => { result.reachable[path] = await reach(path); }));
    console.log(JSON.stringify(result));`;
  await Promise.all(
    (["governed", "strict"] as const).map(async profile => {
      results[`socketWalk_${profile}`] = await worker(`socket-walk-${profile}`, [process.execPath, "-e", walk], { profile });
    }),
  );
} finally {
  Object.defineProperty(Socket.prototype, "connect", connectDescriptor);
  origin.stop(true); daemon.kill();
  for (const server of hostSockets) server.close();
}
console.log(JSON.stringify({ originPort, sshPort, calls, hostConnections, results }));
