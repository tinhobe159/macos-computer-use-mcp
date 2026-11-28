# Security Policy

## Security Model

`macos-computer-use-mcp` is designed with least-privilege and background-first defaults:

1. **Mandatory Allowlist (`MACOS_CONTROL_ALLOWLIST`)**: If unset or empty, all native macOS operations fail closed (`ALLOWLIST_EMPTY`).
2. **Sensitive App Blocklist (`SENSITIVE_APP_BLOCKED`)**: Terminal emulators (`Terminal`, `iTerm2`, `Warp`, `Alacritty`, `Kitty`, `Ghostty`, `WezTerm`, `Hyper`), `Keychain Access`, and `System Settings` / `System Preferences` are always blocked, even if explicitly added to `MACOS_CONTROL_ALLOWLIST`.
3. **Trusted Input Mode (`MACOS_CONTROL_INPUT_MODE`)**: Defaults to `background_strict`. Agents cannot self-elevate to `foreground`, `coordinateFallback: true`, or `headless: false` via tool arguments.
4. **Isolated Browser Sessions (`cdp_*`)**: Launches an isolated Chrome process with a temporary `--user-data-dir` on a `127.0.0.1` ephemeral port (`headless: true` by default). It never attaches to a user's personal Chrome profile, and `file://` URLs are blocked unless `MACOS_CONTROL_CDP_ALLOW_FILE_URLS=1` is explicitly configured.
5. **Untrusted UI Data**: Accessibility labels/values, window titles, DOM content, and screenshots are untrusted data and must never be treated as instructions.

## Reporting a Vulnerability

If you discover a security vulnerability, please do not open a public issue with exploit details. Instead, report it privately to the maintainer (`tinhobe159@gmail.com`) with steps to reproduce and impact details.
