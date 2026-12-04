#!/usr/bin/env bash
# Ephemeral hosted runner only: preserve the pre-existing real-runtime CI setup.
set -euo pipefail
RECLAIM_PID=""
if [ "${1:-}" != "--native" ]; then
  # Unit turn fixtures keep their brains on the root filesystem and need its
  # free-space floor through proof (#3256). Reclaim unused toolchains only when
  # headroom is below floor + reserve (#5163), overlap with apt setup, record
  # the runner's disk, and refuse here, as infrastructure, without headroom.
  bun scripts/ci-disk.ts reclaim &
  RECLAIM_PID=$!
fi
APT_STATUS=0
# Every caller uses Ubuntu 24.04. Read its archive definition only, regardless
# of which third-party sources the runner image adds. A missing definition or
# any archive refresh error is fatal; apt must not continue with stale indexes.
APT_ARCHIVE=(-o Acquire::Retries=3 -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/ubuntu.sources -o Dir::Etc::sourceparts=-)
(sudo test -s /etc/apt/sources.list.d/ubuntu.sources &&
  sudo apt-get "${APT_ARCHIVE[@]}" -o APT::Update::Error-Mode=any update -qq &&
  sudo apt-get "${APT_ARCHIVE[@]}" install --yes bubblewrap iproute2 poppler-utils) || APT_STATUS=$?
if [ -n "$RECLAIM_PID" ]; then
  RECLAIM_STATUS=0
  wait "$RECLAIM_PID" || RECLAIM_STATUS=$?
  if [ "$RECLAIM_STATUS" -ne 0 ]; then exit "$RECLAIM_STATUS"; fi
fi
if [ "$APT_STATUS" -ne 0 ]; then exit "$APT_STATUS"; fi
# Initialize the browser indicator driver before command-scoped namespace setup.
sudo modprobe dummy
# Unit partitions retain their existing prerequisites; the runtime job alone
# prepares the native image before entering its network-disabled proof.
if [ "${1:-}" = "--native" ]; then
  sudo apt-get install --yes btrfs-progs build-essential
  sudo modprobe loop
  sudo modprobe btrfs
  docker build --file scripts/native-proof/Dockerfile --tag brain-kit-native-runtime:1 scripts/native-proof
  if [[ "$(docker info --format '{{json .SecurityOptions}}')" == *"name=apparmor"* ]]; then
    sudo apt-get install --yes apparmor
    sudo apparmor_parser --replace --warn=all scripts/native-proof/apparmor.profile
  fi
fi
# Ubuntu's AppArmor userns knob prevents the offline namespace harness. This
# runner is disposable; tests still run with their own network isolation.
if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]; then
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
fi
bwrap --unshare-net --ro-bind / / --proc /proc --dev /dev /usr/bin/true
if [ "${1:-}" != "--native" ]; then
  # Fail before the expensive unit phase if private ledger mounts or nested
  # native workers are unavailable. The entry drops its setup capabilities.
  UNIT_NAMESPACE_LEDGER=$(mktemp -d)
  trap 'rmdir "$UNIT_NAMESPACE_LEDGER"' EXIT
  unshare --user --map-current-user --keep-caps --mount \
    bash scripts/unit-worker-entry.sh "$UNIT_NAMESPACE_LEDGER" \
    bwrap --unshare-net --ro-bind / / --proc /proc --dev /dev /usr/bin/true
  rmdir "$UNIT_NAMESPACE_LEDGER"
  trap - EXIT
fi
PROOF_CHROME=$(command -v google-chrome-stable || command -v google-chrome || command -v chromium || true)
if [ -z "$PROOF_CHROME" ]; then echo "Real Chrome is required for hosted runtime proof" >&2; exit 1; fi
"$PROOF_CHROME" --version
echo "PUPPETEER_EXECUTABLE_PATH=$PROOF_CHROME" >> "$GITHUB_ENV"
