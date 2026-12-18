#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0

# Run one real E2E shard with host observation around it.
#
# When GitHub stops a hosted runner while a shard is still running, the job ends
# with "The runner has received a shutdown signal" and its upload steps never
# run, so the shard leaves neither a result nor evidence behind. Nothing inside
# the job can see why the platform stopped the machine. What the job can keep is
# what the machine itself was doing until that moment, written to the step
# output so it reaches the job log while the job is still alive:
#
#   [host-observe]  the machine and what this script can read, once at start
#   [host-journal]  system journal lines about privilege, memory and shutdown
#   [host-sample]   memory, disk, load and the largest processes, periodically
#
# Observation is best effort: a machine without a readable journal, or without a
# tool, is observed as far as it allows, and never changes the exit status of
# the shard command.
#
# Usage: observe-real-shard.sh -- <command> [argument...]
# CI_HOST_SAMPLE_SECONDS is the sampling interval in seconds (default 300).

set -uo pipefail

if [[ "${1:-}" != "--" || $# -lt 2 ]]; then
  echo "usage: observe-real-shard.sh -- <command> [argument...]" >&2
  exit 2
fi
shift

interval="${CI_HOST_SAMPLE_SECONDS:-300}"
[[ "$interval" =~ ^[1-9][0-9]*$ ]] || interval=300
workspace="${GITHUB_WORKSPACE:-.}"
start_epoch=$(date +%s)
journal=()
journal_reader=
sampler=

# The lines that name a cause: a privileged command, memory exhaustion, the
# runner's own service, package changes, and the start of a system shutdown.
journal_pattern='sudo(\[[0-9]+\])?:|ci-observe|out of memory|oom-kill|oom_reaper|killed process|systemd-oomd|shutdown|reboot|poweroff|power-off|power key|shutting down|stopping |stopped |actions\.runner|runsvc|Runner\.(Listener|Worker)|apt-get|dpkg|unattended|walinuxagent|waagent'

say() { printf '[host-observe] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# One value of /proc/meminfo, in gibibytes.
meminfo_gib() {
  local kib
  kib=$(awk -v key="$1" '$1 == key ":" { print $2; exit }' /proc/meminfo 2>/dev/null)
  [[ -n "$kib" ]] || { printf 'n/a'; return; }
  awk -v kib="$kib" 'BEGIN { printf "%.1f", kib / 1048576 }'
}

# "used_pct=<n> avail_gib=<n>" for one filesystem.
disk() {
  df -Pk "$1" 2>/dev/null | awk 'NR == 2 { printf "used_pct=%d avail_gib=%.1f", substr($5, 1, length($5) - 1), $4 / 1048576 }'
}

# The three resident processes that hold the most memory.
largest() {
  ps -eo rss=,comm= --sort=-rss 2>/dev/null | head -n 3 | awk '{ printf "%s(%.1fGiB) ", $2, $1 / 1048576 }' | sed 's/ $//'
}

sample() {
  local phase="$1" l1 l5 l15 running swap_total swap_free
  local stamp epoch mem_avail mem_total swap_used root_disk workspace_disk largest_rss
  if ! read -r l1 l5 l15 running _ 2>/dev/null < /proc/loadavg; then l1=? l5=? l15=? running=?/?; fi
  swap_total=$(awk '$1 == "SwapTotal:" { print $2 }' /proc/meminfo 2>/dev/null)
  swap_free=$(awk '$1 == "SwapFree:" { print $2 }' /proc/meminfo 2>/dev/null)
  # Keep one command substitution per simple command: a signal arriving while
  # Bash expands a printf with several $(...) at once can break its trap parser.
  stamp=$(now)
  epoch=$(date +%s)
  mem_avail=$(meminfo_gib MemAvailable)
  mem_total=$(meminfo_gib MemTotal)
  if [[ -n "$swap_total" ]]; then
    swap_used=$(awk -v total="$swap_total" -v free="${swap_free:-0}" 'BEGIN { printf "%d", (total - free) / 1024 }')
  else
    swap_used=n/a
  fi
  root_disk=$(disk /)
  workspace_disk=$(disk "$workspace")
  largest_rss=$(largest)
  printf '[host-sample] %s %s elapsed=%ss mem_avail_gib=%s/%s swap_used_mib=%s load=%s,%s,%s procs=%s root_disk=%s workspace_disk=%s largest_rss=%s\n' \
    "$stamp" "$phase" "$((epoch - start_epoch))" "$mem_avail" "$mem_total" \
    "$swap_used" "$l1" "$l5" "$l15" "${running#*/}" \
    "$root_disk" "$workspace_disk" "$largest_rss"
}

sample_periodically() {
  trap 'exit 0' TERM
  while :; do
    sample periodic
    # The sleeper owns no output stream, so ending this observer never waits on it.
    sleep "$interval" >/dev/null 2>&1 &
    wait $!
  done
}

# Whether `"$@" -n 1` can read the system journal.
journal_readable() {
  local probe
  probe="$("$@" -n 1 -q 2>&1)" || return 1
  [[ "$probe" != *'No journal files were found'* ]]
}

follow_journal() {
  trap 'exit 0' TERM
  shopt -s nocasematch
  local line
  while IFS= read -r line; do
    [[ $line =~ $journal_pattern ]] && printf '[host-journal] %.1000s\n' "$line"
  done < <("${journal[@]}" -f -n 0 -o short-iso --no-pager 2>/dev/null)
}

# Print an observer PID and all of its descendants, parents before children.
observer_tree() {
  local root="$1" pid child stat_path line rest state= ppid= index=0
  local -A children=()
  local -a pending=("$root")
  for stat_path in /proc/[0-9]*/stat; do
    [[ -r "$stat_path" ]] || continue
    line=$(<"$stat_path") 2>/dev/null || continue
    rest=${line##*) }
    read -r state ppid _ <<< "$rest" || continue
    [[ "$ppid" =~ ^[0-9]+$ ]] || continue
    child=${stat_path#/proc/}
    children["$ppid"]+="${child%/stat} "
  done
  while ((index < ${#pending[@]})); do
    pid="${pending[index]}"
    index=$((index + 1))
    printf '%s\n' "$pid"
    for child in ${children["$pid"]:-}; do
      pending+=("$child")
    done
  done
}

stop_observer() {
  local pid="$1" attempt child
  local -a snapshot=() current=()
  [[ -n "$pid" ]] || return 0
  mapfile -t snapshot < <(observer_tree "$pid")
  # Signal descendants before the observer itself, then escalate over both
  # snapshots so an orphaned grandchild cannot keep the caller's pipes open.
  for ((attempt = ${#snapshot[@]} - 1; attempt >= 0; attempt--)); do
    kill -TERM "${snapshot[attempt]}" 2>/dev/null
  done
  # A TERM trap normally stops an observer at once; if it or a descendant does
  # not, cleanup must not wait without a bound.
  for ((attempt = 0; attempt < 25; attempt++)); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.02
  done
  mapfile -t current < <(observer_tree "$pid")
  for child in "${snapshot[@]}" "${current[@]}"; do
    kill -KILL "$child" 2>/dev/null
  done
  wait "$pid" 2>/dev/null
}

cleanup() {
  local status=$?
  trap - EXIT
  stop_observer "$journal_reader"
  stop_observer "$sampler"
  sample final
  say "end status=$status"
  exit "$status"
}

say "start shard=${CI_REAL_SHARD:-unknown} interval=${interval}s command=$*"

# The journal is read with the job's own user. Passwordless sudo is a hosted
# runner's property and is never used on a self-hosted pool.
if command -v journalctl >/dev/null 2>&1; then
  if journal_readable journalctl; then journal=(journalctl)
  elif [[ "${CI_SELF_HOSTED:-false}" != 'true' ]] && sudo -n true 2>/dev/null && journal_readable sudo -n journalctl; then journal=(sudo -n journalctl)
  fi
fi

# From here on every way out, a signal included, ends the observers.
trap cleanup EXIT
trap ':' INT TERM HUP

if ((${#journal[@]})); then
  follow_journal &
  journal_reader=$!
  # The follow must reach the end of the journal before the line below is written.
  sleep 0.5
  # Written by logger and read back by the follow: the proof that journal lines
  # reach the job log. Its absence means the journal could not be followed.
  if command -v logger >/dev/null 2>&1; then logger -t ci-observe "journal follow started for shard ${CI_REAL_SHARD:-unknown}" 2>/dev/null; fi
fi
sample_periodically &
sampler=$!

host_kernel=$(uname -r 2>/dev/null)
host_cpus=$(nproc 2>/dev/null)
host_boot=$(uptime -s 2>/dev/null)
host_mem_total=$(meminfo_gib MemTotal)
host_root_disk=$(disk /)
say "host kernel=${host_kernel} cpus=${host_cpus} boot=${host_boot} mem_total_gib=${host_mem_total} root_disk=${host_root_disk} journal=${journal[*]:-unreadable}"

"$@"
