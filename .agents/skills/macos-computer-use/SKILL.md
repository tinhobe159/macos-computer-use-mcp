---
name: macos-computer-use
description: >-
  Use when automating macOS native apps or web pages via the macos-computer-use MCP server.
  Covers tool selection (CDP vs AX vs foreground-only), Observe-Act-Verify workflow,
  result codes, and session lifecycle.
---

# macOS Computer Use Runbook

## When NOT to Use Computer Use
Prefer APIs, terminal commands, or file tools whenever the task does not require interacting with a live GUI.

## Tool Selection Matrix

| Target | Mode | Workflow |
| :--- | :--- | :--- |
| **Web / Browser** | Background-safe | `cdp_session(start)` → `cdp_navigate` → `cdp_observe` → `cdp_action` → `cdp_screenshot` → `cdp_session(close)` |
| **Native macOS apps** | Background-safe | `list_windows` → `observe_window` → `ax_action` → `capture_window` |
| **Non-AX / Non-CDP GUI** | Foreground-only | Blocked in `background_strict`. Requires trusted `MACOS_CONTROL_INPUT_MODE=foreground` for `focus_app`, `mouse_action`, `keyboard_action`. |

## Observe → Act → Verify Loop
1. **Observe:** Call `observe_window` (native) or `cdp_observe` (browser) to get a fresh `snapshotId`/`selector` and current UI state.
2. **Act:** Dispatch a single targeted action (`ax_action` or `cdp_action`).
3. **Verify:** Check the returned `resultCode` and actual UI/DOM state (`capture_window` / `cdp_screenshot` / re-observe if needed).

## Result Codes & Reporting
- `VERIFIED_SUCCESS` → **PASS** (UI/DOM change confirmed).
- `ACTION_DISPATCHED_UNVERIFIED` → **UNVERIFIED** (do not blind-retry; re-observe state first).
- `BACKGROUND_INPUT_UNSUPPORTED` / `FOREGROUND_PERMISSION_REQUIRED` / `USER_INTERFERENCE_DETECTED` → **BLOCKED** (stop immediately; do not restore focus/cursor or bypass).
- `STALE_TARGET` / `STALE_SNAPSHOT` → Re-run `observe_window` / `cdp_observe` or `cdp_session(list_tabs)`.
- Any other tool failure → **FAIL**.

## Session Lifecycle
Always close managed browser sessions with `cdp_session(action="close")` when done.
