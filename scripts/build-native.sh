#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$ROOT_DIR/bin"

swiftc \
  -O \
  -parse-as-library \
  -framework AppKit \
  -framework CoreGraphics \
  -framework ApplicationServices \
  -framework ScreenCaptureKit \
  "$ROOT_DIR/native/MacosControlBridge.swift" \
  -o "$ROOT_DIR/bin/macos-control-bridge"

chmod +x "$ROOT_DIR/bin/macos-control-bridge"
echo "Built native bridge at $ROOT_DIR/bin/macos-control-bridge"
