#!/bin/sh
# Usage: measure.sh <label>  (env: SPIKE_* passed through). Runs the spike ~22 s muted, samples CPU, then quits.
cd "$(dirname "$0")" || exit 1
if pgrep -f run/osr-mpv-spike >/dev/null || pgrep -x osr-mpv-spike >/dev/null; then echo "a spike is still running"; pgrep -fa osr-mpv-spike; exit 1; fi
[ -e run/libcef.so ] || ./setup-run.sh || exit 1
cp target/release/osr-mpv-spike run/ || exit 1
cd run || exit 1
./osr-mpv-spike > "log-$1.txt" 2>&1 &
p=$!
sleep 12
top -H -b -d 6 -n 2 -w 250 -p $p | awk '/^top -/{n++} n==2' | sed -n 7,14p > "threads-$1.txt"
top -b -d 6 -n 2 -w 250 -p "$(pgrep -d, -f osr-mpv-spike)" | awk '/^top -/{n++} n==2' | sed -n 7,12p > "procs-$1.txt"
nvidia-smi --query-gpu=utilization.gpu,power.draw --format=csv,noheader >> "procs-$1.txt"
kill $p
