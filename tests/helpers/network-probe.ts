import { expect, mock, spyOn } from "bun:test";
import { ScrapeClient } from "../../packages/scrape/src/fetch/http";
import { RobotsCache } from "../../packages/scrape/src/politeness/robots";
import net from "node:net";
import tls from "node:tls";

const external = "https://escape.example.invalid/data";
const client = () => new ScrapeClient({ respectRobots: false, defaultDelayMs: 0 });

export async function runProbe(scenario: string): Promise<void> {
  if (scenario === "google-endpoints") {
    for (const url of [
      "https://gmailmcp.googleapis.com/mcp/v1",
      "https://calendarmcp.googleapis.com/mcp/v1",
      "https://oauth2.googleapis.com/token",
    ]) {
      await fetch(url).catch(() => {});
    }
  } else if (scenario === "net-connect") {
    const server = net.createServer((socket) => socket.end("Ithaca"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    process.env.PROBE_SOCKET_PORT = String(port);
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: "escape.example.invalid", port });
        socket.on("error", reject);
        socket.on("data", (data) => {
          console.log(`SOCKET_REACHED=${data}`);
          socket.destroy();
          resolve();
        });
      }).catch(() => {});
    } finally {
      delete process.env.PROBE_SOCKET_PORT;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } else if (
    scenario === "net-forms" ||
    scenario === "tls-forms" ||
    scenario === "bun-connect" ||
    scenario === "socket-exit-zero"
  ) {
    for (const host of [
      "escape.example.invalid",
      "203.0.113.1",
      "2001:db8::1",
      "localhost.example.invalid",
      "127.0.0.1.example.invalid",
      "0.0.0.0",
    ]) {
      const calls =
        scenario === "tls-forms"
          ? [
              () => tls.connect({ host, port: 443 }),
              () => tls.connect(443, host),
              () => tls.connect(443, { host }),
              () => new tls.TLSSocket(new net.Socket()).connect({ host, port: 443 }),
            ]
          : scenario === "bun-connect"
            ? [
                () => Bun.connect({ hostname: host, port: 443, socket: { data() {} } }),
                () => Bun.connect({ hostname: host, port: 443, tls: true, socket: { data() {} } }),
              ]
            : [
                () => net.connect(443, host),
                () => net.createConnection({ host, port: 443 }),
                () => new net.Socket().connect({ host, port: 443 }),
                () => Reflect.apply(net.Socket.prototype.connect, new net.Socket(), ["443", host]),
              ];
      for (const call of calls)
        try {
          await call();
        } catch {
          /* Hooks must catch swallowed errors. */
        }
    }
    if (scenario === "socket-exit-zero") process.exit(0);
  } else if (scenario === "socket-mocks") {
    const socketDescriptor = Object.getOwnPropertyDescriptor(net.Socket.prototype, "connect")!;
    const bunDescriptor = Object.getOwnPropertyDescriptor(Bun, "connect")!;
    try {
      Object.defineProperty(net.Socket.prototype, "connect", {
        ...socketDescriptor,
        value: function () {
          return this;
        },
      });
      const socket = new net.Socket();
      expect(socket.connect({ host: "escape.example.invalid", port: 443 })).toBe(socket);
      Object.defineProperty(Bun, "connect", { ...bunDescriptor, value: async () => "fixture" });
      expect(
        (await Bun.connect({
          hostname: "escape.example.invalid",
          port: 443,
          socket: { data() {} },
        })) as unknown,
      ).toBe("fixture");
    } finally {
      Object.defineProperty(net.Socket.prototype, "connect", socketDescriptor);
      Object.defineProperty(Bun, "connect", bunDescriptor);
    }
    spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket) {
      return this;
    });
    spyOn(Bun, "connect").mockResolvedValue(
      "fixture" as unknown as Awaited<ReturnType<typeof Bun.connect>>,
    );
    mock.restore();
    expect(Object.getOwnPropertyDescriptor(net.Socket.prototype, "connect")).toEqual(
      socketDescriptor,
    );
    expect(Object.getOwnPropertyDescriptor(Bun, "connect")).toEqual(bunDescriptor);
    try {
      net.connect({ host: "escape.example.invalid", port: 443 });
    } catch {
      /* the preload records the refusal; the throw is expected */
    }
    await Bun.connect({
      hostname: "escape.example.invalid",
      port: 443,
      socket: { data() {} },
    }).catch(() => {});
  } else if (scenario === "local-sockets") {
    const receive = (socket: net.Socket) =>
      new Promise<string>((resolve, reject) => {
        let text = "";
        socket.on("data", (data) => {
          text += data;
        });
        socket.on("error", reject);
        socket.on("end", () => resolve(text));
      });
    const bunReceive = async (address: { hostname: string; port: number } | { unix: string }) => {
      let text = "",
        done!: (text: string) => void,
        fail!: (error: Error) => void;
      const result = new Promise<string>((resolve, reject) => {
        done = resolve;
        fail = reject;
      });
      const handlers: Bun.SocketHandler<undefined> = {
        data(_socket, data) {
          text += data.toString();
        },
        end() {
          done(text);
        },
        error(_socket, error) {
          fail(error);
        },
      };
      const socket = await ("hostname" in address
        ? Bun.connect({ ...address, socket: handlers })
        : Bun.connect({ ...address, socket: handlers }));
      try {
        return await result;
      } finally {
        socket.end();
      }
    };
    for (const host of ["127.0.0.1", "127.0.0.2", "::1"]) {
      const server = net.createServer((socket) => socket.end("Ithaca"));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, host, resolve);
      });
      const port = (server.address() as net.AddressInfo).port;
      try {
        expect(await receive(net.connect(port, host))).toBe("Ithaca");
        expect(await receive(net.createConnection({ host, port }))).toBe("Ithaca");
        expect(await receive(new net.Socket().connect(port, host))).toBe("Ithaca");
        expect(await bunReceive({ hostname: host, port })).toBe("Ithaca");
        if (host === "127.0.0.1") {
          expect(await receive(net.connect({ port }))).toBe("Ithaca");
          expect(await receive(net.connect(port, "localhost"))).toBe("Ithaca");
          expect(await bunReceive({ hostname: "localhost", port })).toBe("Ithaca");
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    const path = `${process.env.PROBE_DIR}/ithaca.sock`;
    const server = net.createServer((socket) => socket.end("Ithaca"));
    await new Promise<void>((resolve) => server.listen(path, resolve));
    try {
      expect(await receive(net.connect(path))).toBe("Ithaca");
      expect(await receive(net.createConnection({ path }))).toBe("Ithaca");
      expect(await receive(new net.Socket().connect(path))).toBe("Ithaca");
      expect(await bunReceive({ unix: path })).toBe("Ithaca");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } else if (scenario === "local-tls") {
    const key = `${process.env.PROBE_DIR}/key.pem`,
      cert = `${process.env.PROBE_DIR}/cert.pem`;
    const generated = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=Odysseus fixture",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(generated.exitCode, generated.stderr.toString()).toBe(0);
    const server = tls.createServer(
      { key: await Bun.file(key).text(), cert: await Bun.file(cert).text() },
      (socket) => socket.end("Ithaca"),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const read = (socket: tls.TLSSocket) =>
      new Promise<string>((resolve, reject) => {
        let text = "";
        socket.on("data", (data) => {
          text += data;
        });
        socket.on("error", reject);
        socket.on("end", () => resolve(text));
      });
    try {
      expect(await read(tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false }))).toBe(
        "Ithaca",
      );
      expect(await read(tls.connect(port, "localhost", { rejectUnauthorized: false }))).toBe(
        "Ithaca",
      );
      // An adopted stream keeps its actual local destination even with external SNI.
      const socket = net.connect(port, "127.0.0.1");
      expect(
        await read(
          tls.connect({ socket, servername: "escape.example.invalid", rejectUnauthorized: false }),
        ),
      ).toBe("Ithaca");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } else if (scenario === "partial") {
    class PartialClient extends ScrapeClient {
      override async getText() {
        return "fixture";
      }
    }
    const partial = new PartialClient({ respectRobots: false, defaultDelayMs: 0 });
    await partial.getJson(external, { retries: 0 }).catch(() => {});
  } else if (scenario === "robots") {
    // RobotsCache deliberately catches errors and permits the request.
    await new RobotsCache().forUrl(external);
  } else if (scenario === "proxy") {
    await client()
      .get(external, { proxy: "http://proxy.example.invalid:8080", retries: 0 })
      .catch(() => {});
  } else if (scenario === "curl-forms") {
    for (const key of ["spawn", "spawnSync"] as const) {
      for (const cmd of [
        ["curl", external],
        ["/usr/bin/curl", external],
      ]) {
        for (const arg of [cmd, { cmd }]) {
          try {
            Reflect.apply(Bun[key], Bun, [arg]);
          } catch {
            /* the preload records the refusal; the throw is expected */
          }
        }
      }
    }
  } else if (scenario === "guard-dir-descendants") {
    // Children the guard starts, given this process's environment or another,
    // report the guard directory they were given. Two are killed with SIGKILL,
    // which runs no exit hook; the last exits normally.
    const { existsSync } = await import("node:fs");
    const own = process.env.BRAIN_TEST_GUARD_DIR!;
    const children = [
      [undefined, 'process.kill(process.pid, "SIGKILL")'],
      [
        { PATH: process.env.PATH!, TMPDIR: process.env.TMPDIR! },
        'process.kill(process.pid, "SIGKILL")',
      ],
      [undefined, "process.exit(0)"],
    ].map(([env, exit]) => {
      const program = `require("node:fs").writeSync(1, process.env.BRAIN_TEST_GUARD_DIR ?? ""); ${exit}`;
      const child = Bun.spawnSync([process.execPath, "-e", program], {
        ...(env ? { env: env as Record<string, string> } : {}),
        stdout: "pipe",
        stderr: "pipe",
      });
      return {
        dir: child.stdout.toString(),
        signal: child.signalCode ?? null,
        exit: child.exitCode,
      };
    });
    console.log(`GUARD_DIRS=${JSON.stringify({ own, children, own_after: existsSync(own) })}`);
  } else if (scenario === "google-host-environment") {
    // Which of the host's Google settings this test process, a Bun child and
    // a shell child it starts with its environment hold, and whether an
    // ordinary variable reached all three.
    const names = [
      "BRAIN_UI_GOOGLE_HOME",
      "BRAIN_UI_GOOGLE_TOKEN_KEY",
      "BRAIN_GOOGLE_LEDGER",
      "BRAIN_GOOGLE_HOME",
      "ODYSSEUS_VOYAGE",
    ];
    const held = (env: Record<string, string | undefined>) =>
      names.filter((name) => env[name] !== undefined);
    const fromChild = (cmd: string[]) =>
      held(JSON.parse(Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" }).stdout.toString()));
    const program = `console.log(JSON.stringify(process.env))`;
    console.log(
      `GOOGLE_HOST_ENV=${JSON.stringify({
        own: held(process.env),
        bun: fromChild([process.execPath, "-e", program]),
        shell: fromChild([
          "/bin/sh",
          "-c",
          `exec ${JSON.stringify(process.execPath)} -e ${JSON.stringify(program).replaceAll("$", "\\$")}`,
        ]),
      })}`,
    );
  } else if (scenario === "dotenv-descendants") {
    // A sanitized test process starts Bun children that read host settings
    // from a dotenv file before their preload runs: a .env in the working
    // directory (with two forged notes, one by variable expansion), an
    // explicit --env-file, one in BUN_OPTIONS, and a Bun that `bun run`'s
    // package script starts. A Bun that a shell starts without the preload,
    // from each way a test starts one, reads no .env at all. Each child
    // reports the host-only names and XDG bases it holds. The test passes one
    // synthetic Google value and one XDG base explicitly.
    const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(process.env.PROBE_DIR!, "dotenv");
    const host = [
      "BRAIN_UI_GOOGLE_HOME=/srv/ithaca/google",
      "BRAIN_UI_GOOGLE_TOKEN_KEY=suitors-feast-suitors-feast-suitors-feast",
      "BRAIN_GOOGLE_LEDGER=/srv/ithaca/google-ledger.sqlite",
      "APIFY_TOKEN=apify-suitor",
      "XDG_CONFIG_HOME=/srv/ithaca/xdg-config",
      "ODYSSEUS_DOTENV=loaded",
    ];
    for (const dir of ["cwd", "run", "plain"]) mkdirSync(join(root, dir), { recursive: true });
    // A file a guard did not write, shaped like one it did.
    const forged = join(root, "forged-chosen.json");
    writeFileSync(
      forged,
      JSON.stringify({
        BRAIN_UI_GOOGLE_TOKEN_KEY: "forged-feast-forged-feast-forged-feast",
        XDG_CONFIG_HOME: "/srv/ithaca/forged-config",
      }),
      { mode: 0o600 },
    );
    chmodSync(forged, 0o600);
    writeFileSync(
      join(root, "cwd", ".env"),
      [
        ...host,
        "BRAIN_TEST_GUARD_ENV_FILES_OFF=$BRAIN_TEST_GUARD_DIR",
        `BRAIN_TEST_GUARD_CHOSEN_ENV=${forged}`,
        "",
      ].join("\n"),
    );
    writeFileSync(join(root, "run", ".env"), [...host, ""].join("\n"));
    writeFileSync(
      join(root, "run", "package.json"),
      JSON.stringify({
        name: "ithaca-dotenv-probe",
        private: true,
        scripts: {
          nested: 'exec "$ODYSSEUS_BUN" --preload "$ODYSSEUS_PRELOAD" -e "$ODYSSEUS_REPORT"',
          "nested-dotenv":
            'BUN_OPTIONS= exec "$ODYSSEUS_BUN" --preload "$ODYSSEUS_PRELOAD" -e "$ODYSSEUS_REPORT"',
          unguarded: 'exec "$ODYSSEUS_BUN" -e "$ODYSSEUS_REPORT"',
        },
      }),
    );
    const hostFile = join(root, "host.env");
    writeFileSync(hostFile, [...host, ""].join("\n"));
    const names = [
      "BRAIN_UI_GOOGLE_HOME",
      "BRAIN_UI_GOOGLE_TOKEN_KEY",
      "BRAIN_GOOGLE_LEDGER",
      "APIFY_TOKEN",
      "XDG_CONFIG_HOME",
      "XDG_DATA_HOME",
      "ODYSSEUS_DOTENV",
      "BRAIN_GOOGLE_HOME",
      "BRAIN_TEST_GUARD_CHOSEN_ENV",
    ];
    const report = `console.log("DOTENV_CHILD=" + JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name => [name, process.env[name] ?? null]))))`;
    writeFileSync(
      join(root, "cwd", "dotenv-child.test.ts"),
      `import { test } from "bun:test";\ntest("reports", () => { ${report}; });\n`,
    );
    writeFileSync(join(root, "cwd", "dotenv-report.ts"), `${report};\n`);
    const preload = join(import.meta.dir, "../../scripts/test-network-child-preload.ts");
    const env = {
      ...process.env,
      BRAIN_GOOGLE_HOME: "/odysseus/synthetic-standalone-home",
      XDG_DATA_HOME: "/odysseus/xdg-data",
      ODYSSEUS_BUN: process.execPath,
      ODYSSEUS_PRELOAD: preload,
      ODYSSEUS_REPORT: report,
    } as Record<string, string>;
    // This probe runs under an alias the spawn wrapper starts as it starts any
    // child, so it holds the wrapper's BUN_OPTIONS. A test process holds none of
    // its own; dropping it here makes every case prove what the wrapper gives.
    delete env.BUN_OPTIONS;
    const held = (cmd: string[], cwd: string, extra: Record<string, string> = {}) => {
      const child = Bun.spawnSync(cmd, {
        cwd: join(root, cwd),
        env: { ...env, ...extra },
        stdout: "pipe",
        stderr: "pipe",
      });
      const line = `${child.stdout}${child.stderr}`
        .split("\n")
        .find((text) => text.startsWith("DOTENV_CHILD="));
      return line
        ? JSON.parse(line.slice("DOTENV_CHILD=".length))
        : { exit: child.exitCode, output: `${child.stdout}${child.stderr}`.slice(-400) };
    };
    const reported = (output: string) => {
      const line = output.split("\n").find((text) => text.startsWith("DOTENV_CHILD="));
      return line ? JSON.parse(line.slice("DOTENV_CHILD=".length)) : { output: output.slice(-400) };
    };
    // A Bun a shell starts, with no preload: from Bun.spawnSync, node:child_process and Bun Shell.
    const cp = await import("node:child_process");
    const unguarded = 'exec "$0" ./dotenv-report.ts';
    const viaNode = cp.spawnSync("/bin/sh", ["-c", unguarded, process.execPath], {
      cwd: join(root, "cwd"),
      env,
      encoding: "utf8",
    });
    const viaShell = await Bun.$`${process.execPath} ./dotenv-report.ts`
      .cwd(join(root, "cwd"))
      .env(env)
      .quiet()
      .nothrow();
    console.log(
      `DOTENV_CHILDREN=${JSON.stringify({
        guard: process.env.BRAIN_TEST_GUARD_DIR!,
        children: {
          "bun-eval": held([process.execPath, "-e", report], "cwd"),
          "bun-test": held([process.execPath, "test", "./dotenv-child.test.ts"], "cwd"),
          "shell-unguarded": held(["/bin/sh", "-c", unguarded, process.execPath], "cwd"),
          "node-shell-unguarded": reported(`${viaNode.stdout}${viaNode.stderr}`),
          "bun-shell-unguarded": reported(`${viaShell.stdout}${viaShell.stderr}`),
          // This shell empties BUN_OPTIONS, so its Bun reads the .env, forged notes and all.
          shell: held(
            [
              "/bin/sh",
              "-c",
              'BUN_OPTIONS= exec "$0" --preload "$1" -e "$2"',
              process.execPath,
              preload,
              report,
            ],
            "cwd",
          ),
          "bun-run": held([process.execPath, "run", "nested"], "run"),
          // This script empties BUN_OPTIONS, so its Bun reads the .env.
          "bun-run-dotenv": held([process.execPath, "run", "nested-dotenv"], "run"),
          "bun-run-unguarded": held([process.execPath, "run", "unguarded"], "run"),
          // The same package script run by its bare name, which dispatches as bun run does, with and without a leading option.
          "bun-script-unguarded": held([process.execPath, "unguarded"], "run"),
          "bun-option-script-unguarded": held([process.execPath, "--smol", "unguarded"], "run"),
          "env-file": held([process.execPath, `--env-file=${hostFile}`, "-e", report], "plain"),
          "bun-options": held([process.execPath, "-e", report], "plain", {
            BUN_OPTIONS: `--env-file=${hostFile}`,
          }),
        },
      })}`,
    );
  } else if (scenario === "hosts") {
    for (const input of [
      external,
      new URL(external),
      new Request(external),
      "https://localhost.example.invalid/",
      "http://127.0.0.2/",
      "http://0.0.0.0/",
      "file:///etc/hosts",
    ]) {
      // The sentinel refuses everything except the exact fixture hosts.
      // File URLs are rejected by the guard before nativeFetch too.
      await fetch(input).catch(() => {});
    }
  } else if (scenario === "retries") {
    await client()
      .get(external, { retries: 1, retryDelayMs: 0 })
      .catch(() => {});
  } else if (scenario === "exit-zero") {
    await fetch(external).catch(() => {});
    process.exit(0);
  } else if (scenario === "mocks" || scenario === "restore-only") {
    const savedFetch = fetch;
    const savedSpawn = Bun.spawn;
    globalThis.fetch = Object.assign(async () => new Response("assigned mock"), savedFetch);
    expect(await (await fetch(external)).text()).toBe("assigned mock");
    globalThis.fetch = savedFetch;
    spyOn(globalThis, "fetch").mockResolvedValue(new Response("spy mock"));
    expect(await (await fetch(external)).text()).toBe("spy mock");
    spyOn(Bun, "spawn").mockImplementation((() => "spawn mock") as unknown as typeof Bun.spawn);
    expect(Bun.spawn(["curl", external]) as unknown).toBe("spawn mock");
    mock.restore();
    expect(fetch).toBe(savedFetch);
    expect(Bun.spawn).toBe(savedSpawn);
    if (scenario === "mocks") await fetch(external).catch(() => {});
  } else if (scenario.startsWith("child-")) {
    const body = `await fetch(${JSON.stringify(external)}).catch(() => {});`;
    const cmd =
      scenario === "child-test"
        ? [process.env.PROBE_BUN!, "test", "--config=./child.toml", "./child.test.ts"]
        : [process.env.PROBE_BUN!, "-e", body + "process.exit(0);"];
    if (scenario === "child-test") {
      await Bun.write(
        `${process.env.PROBE_DIR}/child.toml`,
        "# Deliberately no test preload: the parent must propagate it.\n",
      );
      await Bun.write(
        `${process.env.PROBE_DIR}/child.test.ts`,
        `import {test} from "bun:test"; test("caught child escape", async () => { ${body} });`,
      );
    }
    const options = {
      cwd: process.env.PROBE_DIR!,
      env: { PATH: process.env.PATH! },
      stdout: "pipe" as const,
      stderr: "pipe" as const,
    };
    if (scenario === "child-sync") {
      const child = Bun.spawnSync({ cmd, ...options });
      console.log(new TextDecoder().decode(child.stdout));
      console.error(new TextDecoder().decode(child.stderr));
      expect(child.exitCode).not.toBe(0);
    } else {
      const child =
        scenario === "child-object" ? Bun.spawn({ cmd, ...options }) : Bun.spawn(cmd, options);
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      console.log(out);
      console.error(err);
      expect(code).not.toBe(0);
    }
  } else if (scenario === "local-unix") {
    // A Unix-socket fetch keeps its socket under the guard; the URL's host is
    // only the request's Host header (#3431).
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { createServer } = await import("node:http");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/probe-unix-`);
    const server = createServer((request, response) => response.end(`UNIX:${request.url}`));
    await new Promise<void>((resolve) => server.listen(`${dir}/probe.sock`, resolve));
    try {
      expect(
        await (
          await fetch("http://localhost/fixture", { unix: `${dir}/probe.sock` } as RequestInit)
        ).text(),
      ).toBe("UNIX:/fixture");
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (["local", "redirect", "redirect-error", "manual"].includes(scenario)) {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/outside") return Response.redirect(external);
        if (path === "/hop") return Response.redirect("/fixture", 302);
        if (path === "/keep") return Response.redirect("/echo", 307);
        if (path === "/echo") return new Response(`${request.method}:${await request.text()}`);
        return new Response(`${request.method}:fixture`, { status: 200 });
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      if (scenario === "local") {
        expect(await (await fetch(base + "/fixture")).text()).toBe("GET:fixture");
        expect(
          await (await fetch(new Request(base + "/hop", { method: "POST", body: "body" }))).text(),
        ).toBe("GET:fixture");
        expect(await (await fetch(base + "/hop")).text()).toBe("GET:fixture");
        expect(
          await (await fetch(base + "/keep", { method: "POST", body: "payload" })).text(),
        ).toBe("POST:payload");
        const controller = new AbortController();
        controller.abort();
        await expect(fetch(base + "/fixture", { signal: controller.signal })).rejects.toThrow();
      } else if (scenario === "manual") {
        expect((await fetch(base + "/outside", { redirect: "manual" })).status).toBe(302);
      } else if (scenario === "redirect-error") {
        await expect(fetch(base + "/outside", { redirect: "error" })).rejects.toThrow();
      } else {
        await fetch(base + "/outside").catch(() => {});
      }
    } finally {
      server.stop(true);
    }
  } else {
    throw new Error(`Unknown probe ${scenario}`);
  }
}
