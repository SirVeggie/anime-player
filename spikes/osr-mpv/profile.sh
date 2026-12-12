#!/bin/sh
# Usage: profile.sh <label>: runs the spike muted, samples the main thread's stack 15 times, then quits.
cd "$(dirname "$0")" || exit 1
if pgrep -x osr-mpv-spike >/dev/null; then echo "a spike is still running"; exit 1; fi
[ -e run/libcef.so ] || ./setup-run.sh || exit 1
cp target/release/osr-mpv-spike run/ || exit 1
cd run || exit 1
SPIKE_PTRACE=1 ./osr-mpv-spike > "log-$1.txt" 2>&1 &
p=$!
sleep 10
: > "stacks-$1.txt"
for i in $(seq 1 15); do
  echo "=== sample $i" >> "stacks-$1.txt"
  eu-stack -p $p -1 2>/dev/null | head -n 40 >> "stacks-$1.txt"
  eu-stack -p $p 2>/dev/null | awk -v t="TID $p:" '$0 ~ t {f=1; print; next} /^TID/ {f=0} f' | head -n 30 >> "stacks-$1.txt"
  sleep 0.3
done
kill $p
