#!/usr/bin/env bash
# Run all host-side checks and write logs under evidence/host/.
# Does NOT touch the installed DSH package or the real profile.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASK="$(cd "${HERE}/../.." && pwd)"
EV="${TASK}/evidence/host"
mkdir -p "${EV}"
LOG="${EV}/commands.log"
{
  echo "# host checks run at $(date -Iseconds)"
  echo "# node $(node --version)"
  echo "# cwd: ${HERE}"
} > "${LOG}"

run() {
  local label="$1"; shift
  local out="${EV}/${label}.log"
  printf '\n$ %s\n' "$*" >> "${LOG}"
  set +e
  "$@" > "${out}" 2>&1
  local rc=$?
  set -e
  echo "[exit ${rc}] -> evidence/host/${label}.log" >> "${LOG}"
  if [ "${rc}" -ne 0 ]; then
    tail -n 40 "${out}" >&2
    return "${rc}"
  fi
}

run test_host_patch node --test "${HERE}/test_host_patch.mjs"
run test_replay node "${HERE}/test_replay.mjs" --out "${EV}/replay_test.json"
run bench_host_patch node "${HERE}/bench_host_patch.mjs" --out "${EV}/bench_host_patch.json"
run syntax_check node --check "${HERE}/patched-lib-index.js"
run apply_script_check node --check "${HERE}/apply_host_patch.mjs"

printf '\n[all host checks passed]\n' >> "${LOG}"
cat "${LOG}"
