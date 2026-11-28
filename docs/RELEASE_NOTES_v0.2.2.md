# Release Notes — v0.2.2 (CDP Selector Correctness & MCP Schema Discovery)

**Date:** 2026-11-28  
**Branch:** `fix/v0.2.2-cdp-targets-and-tool-discovery` (based on `main` / `88b7caa`)

## Summary

`v0.2.2` fixes two critical integration bugs discovered during live Antigravity workflow testing:
1. **CDP selector correctness:** Prevents `cdp_observe` from emitting non-unique `nth-of-type` selectors and prevents `cdp_action` from silently clicking the first match when a selector is ambiguous.
2. **MCP tool schema discovery:** Fixes `tools/list` JSON Schema serialization so all 12 tools—including `cdp_action`, `cdp_session`, and nested `expectedOutcome.condition`—expose their full input schemas to MCP clients.

## What Changed

- **Scoped, document-unique selectors in `cdp_observe` (`src/cdp.ts`):**
  - Prefers unique IDs (properly CSS-escaped; duplicate IDs are handled with `[id="..."]` + ancestor scoping), reliable attributes (`data-testid`, `name`, `aria-label`, etc.), and scoped ancestor paths verified to match exactly 1 element via `document.querySelectorAll`.
  - **Optional `selector` behavior:** If no document-unique selector can be constructed (for example, elements inside Shadow DOM or un-identifiable repeated nodes), `selector` is omitted from the observed element rather than falling back to a non-unique relative `nth-of-type` selector.
- **Pre-dispatch selector validation in `cdp_action` (`src/cdp.ts`, `src/receipt.ts`):**
  - `AMBIGUOUS_TARGET` (`executionStatus: "blocked"`, `verificationStatus: "not_run"`): Returned when a selector matches more than 1 element, instead of silently targeting the first match.
  - `STALE_TARGET` (`executionStatus: "blocked"`, `verificationStatus: "not_run"`): Returned when a selector matches 0 elements.
  - `INVALID_ARGS`: Returned when a selector is syntactically invalid CSS.
- **Full MCP schema exposure (`src/schemas.ts`, `src/server.ts`):**
  - Exported unwrapped `ZodObject` schemas for MCP SDK `registerTool` `inputSchema` while enforcing cross-field `.superRefine()` rules via runtime validators, eliminating empty `properties: {}` in `tools/list` for `ZodEffects`-wrapped tools (`cdp_action`, `cdp_session`, `ax_action`, `focus_app`, `keyboard_action`, `mouse_action`) and preserving nested `expectedOutcome.condition` discovery.

## Known Limitations

- **Remaining stale-target limitations:** `cdp_observe` and `cdp_action` do not yet maintain stable cross-snapshot target identity (`backendNodeId` / `snapshotId` binding). If the DOM mutates between `cdp_observe` and `cdp_action`, a previously valid selector may no longer exist (`STALE_TARGET`) or may become non-unique (`AMBIGUOUS_TARGET`), requiring a fresh `cdp_observe` call. Elements without a document-unique CSS selector (such as Shadow DOM descendants) omit `selector` and must be targeted by coordinates or page-specific attributes.
