/** Execute hosted setup offline: every privileged or network-capable command is a double. */
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tempDirs } from "../../tests/helpers/temp";

const tempDir = tempDirs();
const ROOT = resolve(import.meta.dir, "../..");
function setup(archive: "available" | "unreachable", source = "present") {
  const dir = tempDir("ithaca-runtime-setup-"),
    bin = join(dir, "bin"),
    log = join(dir, "commands");
  mkdirSync(bin);
  writeFileSync(log, "");
  const script = (name: string, body: string) =>
    writeFileSync(join(bin, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
  // No host PATH fallback: an added command must acquire an explicit double.
  for (const command of ["bash", "mktemp", "rmdir"])
    symlinkSync(Bun.which(command)!, join(bin, command));
  script(
    "sudo",
    `printf 'sudo %s\\n' "$*" >> "$SETUP_LOG"
case "$1" in
  apt-get) exec "$@" ;;
  test) [[ "$*" == 'test -s /etc/apt/sources.list.d/ubuntu.sources' && "$UBUNTU_SOURCE" == present ]] ;;
  modprobe|sysctl) exit 0 ;;
  *) exit 99 ;;
esac`,
  );
  script(
    "apt-get",
    `printf 'apt-get %s\\n' "$*" >> "$SETUP_LOG"
if [[ " $* " == *' update '* ]]; then
  if [[ " $* " != *' Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources '* || " $* " != *' Dir::Etc::sourceparts=- '* ]]; then
    echo 'third-party InRelease: 403 Forbidden; repository is not signed' >&2
    exit 100
  fi
  if [[ "$UBUNTU_ARCHIVE" == unreachable ]]; then
    echo 'Ubuntu archive unreachable' >&2
    # apt can otherwise warn and exit 0 using stale indexes.
    [[ " $* " != *' APT::Update::Error-Mode=any '* ]] || exit 100
  fi
fi`,
  );
  for (const command of ["bun", "bwrap", "unshare"]) script(command, "exit 0");
  script("google-chrome-stable", "echo 'Chromium fixture'");
  const result = Bun.spawnSync(["/bin/bash", join(ROOT, "scripts/ci-runtime-setup.sh")], {
    cwd: ROOT,
    env: {
      PATH: bin,
      TMPDIR: dir,
      SETUP_LOG: log,
      UBUNTU_ARCHIVE: archive,
      UBUNTU_SOURCE: source,
      GITHUB_ENV: join(dir, "github-env"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    error: result.stderr.toString(),
    commands: readFileSync(log, "utf8"),
  };
}

test("runtime setup installs its Ubuntu dependencies despite a third-party source returning 403 (#4927)", () => {
  const result = setup("available");
  expect(result.code, `THIRD_PARTY_SOURCE_DOES_NOT_BLOCK_SETUP: ${result.error}`).toBe(0);
  expect(result.commands, "RUNTIME_PACKAGES_INSTALLED").toContain(
    "install --yes bubblewrap iproute2 poppler-utils",
  );
});

test("runtime setup retries archive downloads three times for both update and install (#4927)", () => {
  const result = setup("available");
  expect(result.code, result.error).toBe(0);
  const apt = result.commands.split("\n").filter((line) => line.startsWith("apt-get "));
  expect(apt).toHaveLength(2);
  for (const command of apt)
    expect(command, "ARCHIVE_DOWNLOAD_RETRIES").toContain("-o Acquire::Retries=3 ");
});

test("runtime setup restricts installation to the same Ubuntu archive as its refresh (#4927)", () => {
  const result = setup("available");
  expect(result.code, result.error).toBe(0);
  const apt = result.commands.split("\n").filter((line) => line.startsWith("apt-get "));
  expect(apt).toHaveLength(2);
  expect(apt[0]).toContain(" update ");
  expect(apt[1]).toContain(" install ");
  for (const command of apt) {
    expect(command, "INSTALL_USES_UBUNTU_SOURCELIST").toContain(
      "-o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources",
    );
    expect(command, "INSTALL_EXCLUDES_THIRD_PARTY_SOURCES").toContain("-o Dir::Etc::sourceparts=-");
  }
});

test("runtime setup fails before install when the Ubuntu archive is unreachable (#4927)", () => {
  const result = setup("unreachable");
  expect(result.code, "ARCHIVE_FAILURE_IS_FATAL").toBe(100);
  expect(result.error).toContain("Ubuntu archive unreachable");
  expect(result.commands).toContain("update");
  expect(result.commands, "NO_INSTALL_WITH_STALE_INDEXES").not.toContain("install");
});

test("runtime setup refuses a missing Ubuntu source instead of refreshing nothing (#4927)", () => {
  const result = setup("available", "missing");
  expect(result.code, "MISSING_UBUNTU_SOURCE_IS_FATAL").not.toBe(0);
  expect(result.commands).not.toContain("apt-get");
});
