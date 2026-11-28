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
1. **Observe:** Call `observe_window` (native) or `cdp_observe` (browser) to get a fresh `snapshotId`/`selector` and current UI state. `cdp_observe` returns only document-unique selectors (unique IDs, reliable attributes, or scoped ancestor paths); if no unique selector exists (e.g., Shadow DOM), `selector` is omitted rather than exposing a non-unique `nth-of-type`.
2. **Act:** Dispatch a single targeted action (`ax_action` or `cdp_action`). `cdp_action` rejects ambiguous (`AMBIGUOUS_TARGET`), missing (`STALE_TARGET`), or invalid (`INVALID_ARGS`) selectors before dispatch. For `cdp_action` / `cdp_navigate`, you may pass an optional typed `expectedOutcome` (`mode: "state_transition"` or `"final_state"`, with a required `condition` wrapper: `element_visible`, `element_hidden`, `text_equals`, `value_equals`, `url_matches`, `element_count`), e.g.:
   ```json
   {
     "mode": "final_state",
     "condition": { "type": "element_visible", "selector": "#panel" }
   }
   ```
3. **Verify:** Inspect the Unified Action Receipt (`executionStatus`, `verificationStatus`, `resultCode`, `evidence`, `safeToRetry`) and actual UI/DOM state (`capture_window` / `cdp_screenshot` / re-observe if needed).

## Unified Action Receipt & Reporting
- `executionStatus: "dispatched"` + `verificationStatus: "passed"` (`VERIFIED_SUCCESS`) → **PASS** (UI/DOM change confirmed in `evidence`).
- `executionStatus: "dispatched"` + `verificationStatus: "inconclusive" | "not_run"` (`ACTION_DISPATCHED_UNVERIFIED`) → **UNVERIFIED** (do not blind-retry; re-observe state first).
- `executionStatus: "unknown"` + `verificationStatus: "inconclusive"` (`safeToRetry: false`, e.g. `TIMEOUT`, `CDP_TIMEOUT`, `CDP_DISCONNECTED`, `CDP_BROWSER_CRASHED`, `BRIDGE_CRASHED`) → **UNKNOWN** (never blind-retry; re-observe UI/DOM state before acting again).
- `executionStatus: "blocked"` + `verificationStatus: "not_run"` (`BACKGROUND_INPUT_UNSUPPORTED`, `FOREGROUND_PERMISSION_REQUIRED`, `USER_INTERFERENCE_DETECTED`, `STALE_SNAPSHOT`, `STALE_TARGET`, etc.) → **BLOCKED** (stop or re-observe as appropriate; never restore focus/cursor or bypass).
- `executionStatus: "failed"` → **FAIL**.

## Session Lifecycle
Always close managed browser sessions with `cdp_session(action="close")` when done.
