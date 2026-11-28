# Release Notes — v0.3.0 (Context-aware Semantic Observation)

## Summary

`v0.3.0` upgrades `cdp_observe` so agents receive structured UI surface context, semantic element states, table-row/form/dialog context, and visible UI feedback in a single read-only observation without adding new MCP tools or dependencies.

## Key Changes

1. **Default Observation Ordering (`scope: "auto"`):**
   - `cdp_observe` now defaults to `scope: "auto"`, prioritizing elements in 6 deterministic tiers before applying `maxElements`:
     1. Focused element (`document.activeElement`)
     2. Active overlay options and triggers (expanded comboboxes, listboxes, menus, popovers, including late-appended portal overlays)
     3. Active dialog or panel controls
     4. Invalid or empty required fields
     5. Other in-viewport interactive elements
     6. Off-screen and background elements
   - Priority surfaces are collected independently before background DOM scanning (`MAX_SCAN_NODES = 1500`) so large forms cannot starve active overlays.
2. **Optional Scope Parameters:**
   - `scope`: `"auto"` (default), `"page"` (full page in DOM order), `"active_surface"` (detected active dialog/overlay/popover), or `"selector"` (subtree of a unique CSS `selector`).
   - `selector`: Required when `scope: "selector"`; rejected with `INVALID_ARGS`, `STALE_TARGET`, or `AMBIGUOUS_TARGET` if invalid, missing, or non-unique.
3. **Output Limits & Coverage Metadata:**
   - `maxElements` (default `100`, range `1..300`), `MAX_SCAN_NODES` (`1500`), and `maxPayloadBytes` (`65536` UTF-8 bytes across serialized elements, feedback, and metadata).
   - `coverage` reports `scope`, `matchedElements`, `returnedElements`, `omittedElements`, `truncated`, and `scanCapReached`.
4. **Semantic Enrichment, Visible Feedback & Redaction:**
   - Adds `activeSurface` (with `confidence` and `uncertainReason`), bounded `feedback` (`alert`, `live_region`, `validation_error`, `loading`, `empty_state`), and per-element semantic states + `context.{surface, dialog, form, region, row}`.
   - Excludes `input[type="hidden"]` and redacts password values and sensitive tokens across values, labels, descriptions, validation messages, feedback, context, and selectors.

## Remaining Limitations

- **Transient UI feedback:** `cdp_observe` is a single-shot, read-only DOM snapshot without continuous mutation observers or event history; transient messages that disappear before observation are not captured.
- **Semantic coverage:** Active-surface detection relies on standard DOM and WAI-ARIA semantics (`dialog[open]`, `role="dialog"|"alertdialog"|"listbox"|"menu"`, `[popover]:popover-open`, `aria-expanded` + `aria-controls`/`aria-owns`) and reports `uncertain` when competing non-modal surfaces lack focus or modal disambiguation.
