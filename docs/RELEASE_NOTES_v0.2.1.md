# Release Notes — v0.2.1 (Expected Outcome MVP)

**Date:** 2026-11-28  
**Branch:** `feat/v0.2.1-expected-outcome` (based on `v0.2.0` / `6a49e35`)

## Summary

`v0.2.1` adds typed, read-only **Expected Outcome** verification to `cdp_action` and `cdp_navigate`, integrated into the Unified Action Receipt contract.

## What Changed

- **Typed conditions:** `element_visible`, `element_hidden`, `text_equals`, `value_equals`, `url_matches` (`exact` | `contains`), `element_count`.
- **Final-state vs state-transition:** `mode: "final_state"` (default) verifies post-action satisfaction; `mode: "state_transition"` requires the condition to transition from unsatisfied pre-action to satisfied post-action.
- **Single-dispatch & bounded polling:** Validates `expectedOutcome` (including CSS selector syntax) before dispatch, dispatches the action once on the locked session/tab, and bounds each CDP observation request to the remaining `timeoutMs` (`100..10000`, default `2000`; `pollIntervalMs` `25..1000`, default `50`). Failed observations return `inconclusive` and are never treated as element absence.
- **Authoritative verification status:** An explicit `expectedOutcome` is never overridden by generic DOM fingerprint changes (`failed` / `inconclusive` never return `VERIFIED_SUCCESS`).
- **Redaction:** Expected text/value/pattern strings are redacted from receipts, `evidence`, and errors.
