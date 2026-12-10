#!/usr/bin/env bash
# Hosted unit partitions only (#5808). `start` builds every package in the
# background while the job plans, prepares the runtime and warms Chrome;
# `wait` waits for that build and prints its log. The prepared unit tree then
# copies each package's outputs and reuses only those whose recorded build
# fingerprint still matches its own inputs (bootstrapPreparedTree,
# scripts/unit-workers.ts). This build is a seed, not proof: a failed,
# cancelled or unfinished one leaves more packages for the prepared tree's own
# build to compile, and that build reports any real compile error.
set -euo pipefail
dir=tmp/seed-build
case "${1:-}" in
  start)
    mkdir -p "$dir"
    rm -f "$dir/status" "$dir/status.tmp"
    # Its own session: the step ends now, the build survives it, and `wait` can stop the whole group.
    setsid bash -c 'bun run build --jobs=2 > "$1/log" 2>&1; echo "$?" > "$1/status.tmp"; mv "$1/status.tmp" "$1/status"' \
      seed "$dir" < /dev/null > /dev/null 2>&1 &
    echo "$!" > "$dir/pid"
    echo "Workspace build started beside setup"
    ;;
  wait)
    # A hang catch-all above the 60-90 s this build takes on a hosted runner, inside the step's limit.
    deadline=$((SECONDS + ${SEED_BUILD_WAIT_SECONDS:-240}))
    until [ -f "$dir/status" ] || [ "$SECONDS" -ge "$deadline" ]; do sleep 1; done
    cat "$dir/log" 2> /dev/null || true
    if [ -f "$dir/status" ]; then
      echo "Workspace build beside setup exited $(cat "$dir/status"); the prepared tree compiles any package it lacks"
    else
      # Stop it, so nothing writes this checkout's outputs while the proof copies them.
      kill -TERM -- "-$(cat "$dir/pid")" 2> /dev/null || true
      echo "Workspace build beside setup did not finish; the prepared tree compiles every package it lacks"
    fi
    ;;
  *)
    echo "usage: bash scripts/ci-seed-build.sh start|wait" >&2
    exit 2
    ;;
esac
