# Non-interference & Reliability Benchmark

## Prerequisites

- macOS 14.0+ (`arm64` or `x86_64`), Node.js >= 22, Xcode/Swift toolchain
- Built project (`npm run build`)
- `chrome-headless-shell` installed on `PATH` or standard location
- Accessibility permission granted to the terminal/host running `observe_window` / `ax_action`

## Reproducible Commands

- **Automated idle benchmark:**
  ```bash
  npm run build && npm run benchmark:non-interference
  ```
- **Optional manual concurrent-human benchmark** (requires live human operator; never run automatically):
  ```bash
  npm run benchmark:concurrent-manual
  ```

## Measurement Definitions

- **`serverActionProcessingWithVerification` (`receipt.durationMs`):** Elapsed time inside the MCP tool handler from request entry through action dispatch and verification completion (includes verification).
- **`clientObservedVerifiedE2E`:** Client-side wall-clock time around `client.callTool(...)` including JSON-RPC transport, handler processing, action dispatch, and verification.
- **`dispatchOnlyLatency`:** `NOT_MEASURED` (not separately instrumented in production).
- **`continuousSampling`:** Background Swift process polling `NSWorkspace.shared.frontmostApplication`, `CGEvent(source: nil)?.location`, and `NSPasteboard.general.changeCount` every `20ms` across the full benchmark run.

## Sampling Blind Spots & Limitations

- A `20ms` polling interval cannot observe transient cursor, focus, or clipboard excursions that begin and revert strictly between two consecutive samples.
- Automated runs execute on an idle desktop and do not attach a global HID keyboard event tap (`keyboardLeakage: NOT_MEASURED`).
- Results reflect a single machine/display/IME configuration and do not establish universal non-interference guarantees across all macOS versions, multi-monitor setups, or `foreground` mode.
