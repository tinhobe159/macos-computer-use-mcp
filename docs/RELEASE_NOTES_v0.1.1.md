# Release Notes — v0.1.1 (Strict Browser Isolation)

**Date:** 2026-11-28  
**Branch:** `feat/v0.1.1-strict-browser-isolation` (based on `v0.1.0` / `f3fa4c3`)

## Summary

`v0.1.1` eliminates the silent `Google Chrome.app` fallback in `background_strict` mode when `chrome-headless-shell` is not installed, preventing macOS LaunchServices focus-stealing while making CDP browser discovery portable on clean machines and keeping native AX automation fully operational when no CDP browser is available.

## What Changed

- **No automatic `Google Chrome.app` fallback in `background_strict`:** `resolveChromeBinaryPath` now throws `CDP_BROWSER_NOT_FOUND` when `chrome-headless-shell` is absent in `background_strict` mode instead of launching `Google Chrome.app --headless=new`.
- **Explicit trusted overrides only (selection separated from permission):**
  - `MACOS_CONTROL_CDP_BROWSER_PATH=/path/to/binary` — selects a binary path only (validated as an executable file + `realpathSync`); in `background_strict`, non-`chrome-headless-shell` binaries (including `Google Chrome.app` or symlinks to it) are still blocked with `FOREGROUND_PERMISSION_REQUIRED` unless `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1` or `MACOS_CONTROL_INPUT_MODE=foreground` is set.
  - `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1` — explicit opt-in to `Google Chrome.app` fallback in `background_strict` (with reduced non-interference guarantees).
  - `MACOS_CONTROL_INPUT_MODE=foreground` — permits `Google Chrome.app` fallback when foreground mode is already trusted.
- **Portable clean-machine binary discovery:** Searches `PATH` entries, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/bin`, `~/.local/share/chrome-headless-shell`, and `/Applications/chrome-headless-shell` with executable-file checks (`statSync` + `X_OK`), falling back to optional Puppeteer/Playwright caches only if present.
- **Actionable error guidance:** `CDP_BROWSER_NOT_FOUND` errors explain how to install `chrome-headless-shell`, set `MACOS_CONTROL_CDP_BROWSER_PATH`, or enable `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1`.
- **Native AX resilience:** Verified via MCP E2E that `list_windows` and `observe_window` continue working when `cdp_session(start)` returns `CDP_BROWSER_NOT_FOUND`.

## Upgrade / Configuration Notes

- If you rely on `cdp_*` tools in `background_strict` on a clean machine without Puppeteer/Playwright caches, install `chrome-headless-shell` on `PATH` (e.g., `/opt/homebrew/bin/chrome-headless-shell`, `/usr/local/bin/chrome-headless-shell`, or `~/.local/bin/chrome-headless-shell`) or set `MACOS_CONTROL_CDP_BROWSER_PATH`.
- Native AX automation (`list_windows`, `capture_window`, `observe_window`, `ax_action`) requires no browser binary.
