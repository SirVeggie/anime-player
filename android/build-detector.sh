#!/bin/bash
# Run from the repository root with the desktop CEF build environment.
set -euo pipefail
cargo build --manifest-path src-tauri/Cargo.toml --release --locked --example mobile_op_ed
install -m 755 src-tauri/target/release/examples/mobile_op_ed .android.local/updates/detector.new
mv .android.local/updates/detector.new .android.local/updates/detector
