# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-11-28

### Changed
- **Default `cdp_observe` ordering (`scope: "auto"`):** Prioritizes focused elements, active overlay options/triggers, active dialog/panel controls, invalid or empty required fields, and in-viewport interactive elements ahead of off-screen/background elements before applying `maxElements` (`100` default, `1..300`). Priority surfaces are collected independently before background DOM scanning (`MAX_SCAN_NODES = 1500`) so large forms do not starve portal overlays.

### Added
- **Active surface detection & uncertainty reporting (`src/cdp.ts`):** Generic DOM and WAI-ARIA detection of open `<dialog>`, `[role="dialog"]`, `[role="alertdialog"]`, `[popover]:popover-open`, `[role="listbox"]`, `[role="menu"]`, and `[aria-expanded="true"]` + `aria-controls`/`aria-owns` portal overlays, reporting `activeSurface` with `confidence` and `uncertainReason` when competing surfaces are ambiguous.
- **Semantic element enrichment & context (`src/cdp.ts`):** Enriches elements (when evidence exists) with accessible `label`, semantic `role`, `inViewport`, `focused`, `disabled`, `readOnly`, `required`, `invalid`, `checked`, `selected`, `expanded`, `description`, `validationMessage`, and bounded `context` (`surface`, `dialog`, `form`, `region`, `row`), while preserving document-unique selector generation.
- **Visible UI feedback (`src/cdp.ts`):** Bounded `feedback` array (`alert`, `live_region`, `validation_error`, `loading`, `empty_state`; max 20 items, 200 chars/item) without dumping `document.body.innerText` or running continuous mutation observers.
- **Scoped observation & coverage metadata (`src/schemas.ts`, `src/server.ts`, `src/cdp.ts`):** Optional `scope` (`"auto"`, `"page"`, `"active_surface"`, `"selector"`) and `selector` (validated uniquely before scanning), plus `coverage` (`matchedElements`, `returnedElements`, `omittedElements`, `truncated`, `scanCapReached`) and `65,536`-byte UTF-8 payload budgeting across elements and feedback.
- **Redaction & tests (`src/cdp.ts`, `test/cdp-observe.test.ts`, `test/schemas.test.ts`):** Redacts password inputs, `isSensitiveTarget` values, and sensitive tokens across values, labels, descriptions, validation messages, feedback, context, and selectors; adds regression tests and `scripts/benchmark-cdp-observe.mjs`.

## [0.2.2] - 2026-11-28

### Fixed
- **CDP selector uniqueness & pre-dispatch validation (`src/cdp.ts`, `src/receipt.ts`):**
  - `cdp_observe` now generates document-unique CSS selectors (escaped unique IDs, reliable attributes, or scoped ancestor paths verified against `document.querySelectorAll`) and handles duplicate IDs via `[id="..."]` + scoped paths.
  - `cdp_observe` omits `selector` (making it optional) when no document-unique selector exists (e.g., Shadow DOM or un-identifiable elements) instead of emitting a non-unique relative `nth-of-type` selector.
  - `cdp_action` validates selectors before dispatch via `document.querySelectorAll`: rejects multi-match selectors with `AMBIGUOUS_TARGET` (`blocked`/`not_run`), missing selectors with `STALE_TARGET` (`blocked`/`not_run`), and invalid CSS syntax with `INVALID_ARGS`.
- **MCP JSON Schema serialization (`src/schemas.ts`, `src/server.ts`):**
  - Preserved `ZodObject` raw shapes for `registerTool` `inputSchema` and moved cross-field `.superRefine()` checks to runtime validation, ensuring MCP `tools/list` exposes complete non-empty `properties` for all 12 tools (including `cdp_action`, `cdp_session`, and nested `expectedOutcome.condition`).

### Added
- **Tests & documentation:** Added regression tests in `test/cdp.test.ts` (HomeCare Login duplicate-ID/scoped-selector fixture, `AMBIGUOUS_TARGET`, `STALE_TARGET`, `INVALID_ARGS`) and `test/schemas.test.ts` (MCP `tools/list` schema discovery & runtime cross-field validation); updated `README.md`, `.agents/skills/macos-computer-use/SKILL.md`, and `docs/RELEASE_NOTES_v0.2.2.md`.

## [0.2.1] - 2026-11-28

### Added
- **CDP Expected Outcome MVP (`src/schemas.ts`, `src/cdp.ts`, `src/receipt.ts`, `src/server.ts`):**
  - Added optional `expectedOutcome` to `cdp_navigate` and `cdp_action` with 6 typed conditions (`element_visible`, `element_hidden`, `text_equals`, `value_equals`, `url_matches`, `element_count`), bounded polling (`timeoutMs` 100–10,000ms, `pollIntervalMs` 25–1,000ms), and `mode: "final_state" | "state_transition"`.
  - Validates `expectedOutcome` before dispatch, captures pre-action satisfaction, dispatches the action once, never switches tabs/sessions, and maps outcomes to `verificationStatus` (`passed`, `failed`, `inconclusive`, `not_run`) independently of `executionStatus`.
  - Redacts expected text/value/pattern secrets from receipts and evidence.
- **Tests & documentation:** Added `test/expected-outcome.test.ts` covering schema/pre-dispatch validation, disconnect handling, and live CDP E2E scenarios; updated `README.md` and `.agents/skills/macos-computer-use/SKILL.md`.

## [0.2.0] - 2026-11-28

### Added
- **Unified Action Receipt (`src/receipt.ts`):** Standardized action receipts across AX (`ax_action`), CDP (`cdp_navigate`, `cdp_action`), and foreground (`focus_app`, `mouse_action`, `keyboard_action`) tools while preserving backward compatibility of `resultCode` and legacy response fields.
- **Separated execution vs verification status:**
  - `executionStatus`: `"dispatched" | "blocked" | "failed" | "unknown"`
  - `verificationStatus`: `"passed" | "failed" | "inconclusive" | "not_run"`
  - `safeToRetry` + `retryGuidance` when `executionStatus === "unknown"` (`TIMEOUT`, `CDP_TIMEOUT`, `CDP_DISCONNECTED`, `CDP_BROWSER_CRASHED`, `BRIDGE_CRASHED`, `CANCELLED`) to prevent blind retries.
- **Receipt metadata & redaction:** Added `actionId`, `backend`, `target`, `durationMs`, `evidence` (using `valueMatched` instead of echoing raw input), and advisory `safeToRetry: false`; redacts raw action input payloads (`args.text`), `AXSecureTextField`, DOM `type="password"` fields, Bearer tokens, and URL credentials/query params across receipts, legacy fields (`readBackValue`, `details.title`, `details.url`), and errors.
- **Phase-aware execution classification:** Distinguishes pre-dispatch blocks (`blocked`/`not_run`), pre-dispatch failures (`failed`/`not_run`), post-action interference (`USER_INTERFERENCE_DETECTED` during action -> `dispatched`/`inconclusive`), and conservative `unknown`/`inconclusive` for generic or in-flight errors (`TIMEOUT`, `CDP_TIMEOUT`, `CDP_ERROR`, `INTERNAL_ERROR`, `CDP_DISCONNECTED`, `CDP_BROWSER_CRASHED`, `BRIDGE_CRASHED`).
- **Tests & documentation:** Added `test/receipt.test.ts` (unit, redaction, blocked, crash, timeout, duplicate-dispatch prevention, and live CDP receipt E2E); updated tool descriptions, `.agents/rules/computer-use-safety.md`, `.agents/skills/macos-computer-use/SKILL.md`, and `docs/RELEASE_NOTES_v0.2.0.md`.

## [0.1.1] - 2026-11-28

### Changed
- **Strict browser isolation in `background_strict`:** `resolveChromeBinaryPath` no longer falls back automatically to `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` when `chrome-headless-shell` is missing, and separates binary selection (`MACOS_CONTROL_CDP_BROWSER_PATH`) from risky permission: pointing `MACOS_CONTROL_CDP_BROWSER_PATH` at `Google Chrome.app` (or any non-`chrome-headless-shell` binary, including via symlinks) is blocked in `background_strict` unless `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1` or `MACOS_CONTROL_INPUT_MODE=foreground` is set.
- **Explicit trusted fallback configuration:** Fallback to `Google Chrome.app` is now permitted only via explicit `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1` or `MACOS_CONTROL_INPUT_MODE=foreground`.
- **Portable binary discovery:** `findHeadlessShellBinary` now searches `PATH` directories, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/bin`, `~/.local/share/chrome-headless-shell`, and `/Applications/chrome-headless-shell` (verifying executable files via `stat` + `X_OK`) before optional Puppeteer/Playwright caches, so clean machines do not implicitly depend on developer caches.
- **Actionable `CDP_BROWSER_NOT_FOUND` errors:** Missing-backend errors now include clear instructions for installing `chrome-headless-shell`, setting `MACOS_CONTROL_CDP_BROWSER_PATH`, or opting into `MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1`.

### Added
- **Regression tests (`test/cdp.test.ts`):** Coverage for strict missing-backend rejection in `background_strict`, trusted override flags (`MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1`, `MACOS_CONTROL_INPUT_MODE=foreground`, `MACOS_CONTROL_CDP_BROWSER_PATH`), portable clean-machine discovery without Puppeteer/Playwright caches, and native AX tool availability (`list_windows`, `observe_window`) when the CDP backend is unavailable.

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
