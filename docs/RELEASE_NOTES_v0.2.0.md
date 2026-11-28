# Release Notes — v0.2.0 (Unified Action Receipt)

**Date:** 2026-11-28  
**Branch:** `feat/v0.2.0-unified-action-receipt` (based on `v0.1.1` / `ba940af`)

## Summary

`v0.2.0` introduces a **Unified Action Receipt** contract across all AX (`ax_action`), CDP (`cdp_navigate`, `cdp_action`), and foreground (`focus_app`, `mouse_action`, `keyboard_action`) tools, separating execution outcome from verification outcome and enforcing sensitive-value redaction.

## What Changed

- **Separated `executionStatus` & `verificationStatus`:**
  - `executionStatus`: `"dispatched" | "blocked" | "failed" | "unknown"`
  - `verificationStatus`: `"passed" | "failed" | "inconclusive" | "not_run"`
  - Never infers `verified: true` from dispatch alone (e.g., `mouse_action` reports `executionStatus: "dispatched"`, `verificationStatus: "not_run"`).
- **Safe retry semantics for ambiguous execution:** `TIMEOUT`, `CDP_TIMEOUT`, `CDP_DISCONNECTED`, `CDP_BROWSER_CRASHED`, `BRIDGE_CRASHED`, and `CANCELLED` map to `executionStatus: "unknown"`, `verificationStatus: "inconclusive"`, `safeToRetry: false`, with explicit `retryGuidance` prohibiting blind retries. `safeToRetry` is advisory metadata (not runtime idempotency enforcement) and defaults to `false` across `unknown`, `dispatched`, `failed`, and `blocked` outcomes.
- **Standardized receipt fields:** `actionId`, `backend`, `target`, `durationMs`, `evidence` (using `valueMatched` instead of echoing raw text input payloads), `safeToRetry`, while preserving `resultCode` and non-sensitive legacy fields for backward compatibility.
- **Sensitive data & raw input redaction (compatibility note):** Detects `AXSecureTextField` and actual DOM `type="password"` fields via backend metadata, and redacts raw action input payloads (`args.text`) across all receipts, `evidence`, legacy fields (`readBackValue`, `details.title`, `details.url`), and error messages — even for ordinary non-password fields — while preserving legacy field names and `valueMatched` verification evidence.
- **Phase-aware execution classification:** Pre-dispatch rejections map to `blocked`/`not_run`; confirmed pre-dispatch failures map to `failed`/`not_run`; post-action `USER_INTERFERENCE_DETECTED` maps to `dispatched`/`inconclusive` (never `blocked`); and generic/in-flight errors (`CDP_ERROR`, `INTERNAL_ERROR`, `TIMEOUT`, `CDP_TIMEOUT`, `CDP_DISCONNECTED`, `CDP_BROWSER_CRASHED`, `BRIDGE_CRASHED`) conservatively map to `unknown`/`inconclusive`.
- **Updated agent contract:** Updated MCP tool descriptions, `.agents/rules/computer-use-safety.md`, and `.agents/skills/macos-computer-use/SKILL.md`.
