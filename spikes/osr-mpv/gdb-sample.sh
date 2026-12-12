#!/bin/sh
# Runs the spike (static, windowed, no compositor) and records 25 g_main_context_iteration calls.
cd "$(dirname "$0")" || exit 1
if pgrep -x osr-mpv-spike >/dev/null; then echo "a spike is still running"; exit 1; fi
[ -e run/libcef.so ] || ./setup-run.sh || exit 1
cp target/release/osr-mpv-spike run/ || exit 1
cd run || exit 1
SPIKE_PTRACE=1 ./osr-mpv-spike > log-gdb.txt 2>&1 &
p=$!
sleep 10
timeout 60 gdb -p $p -batch -x ../gdb-loop.gdb > gdb-loop.txt 2>&1
sleep 1
kill $p
