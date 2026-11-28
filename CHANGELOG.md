# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-11-28

### Added
- **12 MCP tools** for background-first macOS automation over stdio (`@modelcontextprotocol/sdk` + `zod`):
  - Native window & foreground opt-in tools: `list_windows`, `capture_window`, `focus_app`, `mouse_action`, `keyboard_action`.
  - Background native Accessibility (`AXUIElement`) tools: `observe_window`, `ax_action` with `snapshotId` stale-target protection and read-back verification.
  - Background managed browser (`cdp_*`) tools: `cdp_session`, `cdp_navigate`, `cdp_observe`, `cdp_screenshot`, `cdp_action` using an isolated temporary Chrome profile and `127.0.0.1` ephemeral port.
- **Native Swift CLI bridge** (`native/MacosControlBridge.swift`) using `AppKit`, `CoreGraphics`, `ApplicationServices`, and `ScreenCaptureKit` with zero third-party GUI dependencies.
- **Security & isolation controls**: fail-closed `MACOS_CONTROL_ALLOWLIST`, hardcoded `SENSITIVE_APP_BLOCKED`, trusted `MACOS_CONTROL_INPUT_MODE` (`background_strict` default), window-relative coordinates, topmost occlusion guard, and `AXSecureTextField` redaction.
- **Agent rules & skills**: reusable `.agents/rules/computer-use-safety.md` and `.agents/skills/macos-computer-use/SKILL.md`.
- **Test suites**: unit, integration, CDP lifecycle, and E2E verification scripts (`test/`).
