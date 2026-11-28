export type InputMode = "background_strict" | "background_compatible" | "foreground";

export type ActionResultCode =
  | "VERIFIED_SUCCESS"
  | "ACTION_DISPATCHED_UNVERIFIED"
  | "BACKGROUND_INPUT_UNSUPPORTED"
  | "USER_INTERFERENCE_DETECTED"
  | "FOREGROUND_PERMISSION_REQUIRED";

export interface InputPolicyCheck {
  allowed: boolean;
  effectiveMode: InputMode;
  code?: "FOREGROUND_PERMISSION_REQUIRED" | "BACKGROUND_INPUT_UNSUPPORTED" | "INVALID_INPUT_MODE";
  reason?: string;
}

/**
 * Resolves the trusted input mode from environment configuration.
 * Defaults to "background_strict". Never accepts mode elevation from tool arguments.
 */
export function resolveTrustedInputMode(
  raw: string | undefined = process.env.MACOS_CONTROL_INPUT_MODE
): InputMode {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (!normalized || normalized === "background_strict") {
    return "background_strict";
  }
  if (normalized === "background_compatible") {
    return "background_compatible";
  }
  if (normalized === "foreground") {
    return "foreground";
  }
  // Fail closed to background_strict on unknown values.
  return "background_strict";
}

/**
 * Validates whether a requested action / mode is permitted under the trusted input mode.
 */
export function checkInputPolicy(options: {
  trustedMode: InputMode;
  requiresForeground?: boolean;
  requestedMode?: string;
  coordinateFallback?: boolean;
}): InputPolicyCheck {
  const { trustedMode, requiresForeground = false, requestedMode, coordinateFallback = false } = options;

  if (requestedMode && requestedMode !== trustedMode) {
    if (requestedMode === "foreground") {
      return {
        allowed: false,
        effectiveMode: trustedMode,
        code: "FOREGROUND_PERMISSION_REQUIRED",
        reason:
          "Agent cannot elevate to 'foreground' mode via tool arguments. Set trusted env MACOS_CONTROL_INPUT_MODE=foreground.",
      };
    }
    return {
      allowed: false,
      effectiveMode: trustedMode,
      code: "BACKGROUND_INPUT_UNSUPPORTED",
      reason: `Requested inputMode '${requestedMode}' does not match trusted mode '${trustedMode}'.`,
    };
  }

  if (trustedMode === "background_compatible") {
    return {
      allowed: false,
      effectiveMode: trustedMode,
      code: "BACKGROUND_INPUT_UNSUPPORTED",
      reason:
        "Input mode 'background_compatible' is reserved in P0 and has no background pixel/SkyLight backend enabled.",
    };
  }

  if (trustedMode === "background_strict") {
    if (coordinateFallback) {
      return {
        allowed: false,
        effectiveMode: trustedMode,
        code: "FOREGROUND_PERMISSION_REQUIRED",
        reason:
          "coordinateFallback is forbidden in 'background_strict' mode. Set MACOS_CONTROL_INPUT_MODE=foreground for foreground fallback.",
      };
    }
    if (requiresForeground) {
      return {
        allowed: false,
        effectiveMode: trustedMode,
        code: "FOREGROUND_PERMISSION_REQUIRED",
        reason:
          "This action requires foreground control, which is disabled in 'background_strict' mode. Set MACOS_CONTROL_INPUT_MODE=foreground.",
      };
    }
  }

  return { allowed: true, effectiveMode: trustedMode };
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AccessCheckResult {
  allowed: boolean;
  code?: "ALLOWLIST_EMPTY" | "SENSITIVE_APP_BLOCKED" | "APP_NOT_ALLOWLISTED";
  reason?: string;
}

export const BLOCKED_APP_NAMES = new Set<string>([
  "terminal",
  "iterm2",
  "iterm",
  "warp",
  "alacritty",
  "kitty",
  "ghostty",
  "wezterm",
  "hyper",
  "keychain access",
  "system settings",
  "system preferences",
]);

export const BLOCKED_BUNDLE_IDS = new Set<string>([
  "com.apple.terminal",
  "com.googlecode.iterm2",
  "dev.warp.warp-stable",
  "org.alacritty",
  "net.kovidgoyal.kitty",
  "com.mitchellh.ghostty",
  "com.github.wez.wezterm",
  "co.zeit.hyper",
  "com.apple.keychainaccess",
  "com.apple.systempreferences",
]);

/**
 * Parses a comma-separated allowlist string (e.g. MACOS_CONTROL_ALLOWLIST)
 * into normalized lowercase entries.
 */
export function parseAllowlist(raw: string | undefined = process.env.MACOS_CONTROL_ALLOWLIST): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/**
 * Returns true if the app name or bundle ID is in the hardcoded sensitive-app blocklist.
 */
export function isBlockedApp(appName: string, bundleId = ""): boolean {
  const nameLower = appName.trim().toLowerCase();
  const bundleLower = bundleId.trim().toLowerCase();
  return BLOCKED_APP_NAMES.has(nameLower) || (bundleLower.length > 0 && BLOCKED_BUNDLE_IDS.has(bundleLower));
}

/**
 * Enforces least-privilege access control:
 * 1. Rejects everything if allowlist is empty.
 * 2. Rejects hardcoded sensitive apps even if present in allowlist.
 * 3. Allows only apps matching by appName or bundleId (case-insensitive).
 */
export function checkAppAccess(
  appName: string,
  bundleId: string | undefined,
  allowlist: string[]
): AccessCheckResult {
  if (allowlist.length === 0) {
    return {
      allowed: false,
      code: "ALLOWLIST_EMPTY",
      reason: "MACOS_CONTROL_ALLOWLIST is empty or not set. All macOS control actions are denied.",
    };
  }

  const normalizedBundle = (bundleId ?? "").trim().toLowerCase();
  const normalizedName = appName.trim().toLowerCase();

  if (isBlockedApp(normalizedName, normalizedBundle)) {
    return {
      allowed: false,
      code: "SENSITIVE_APP_BLOCKED",
      reason: `Access denied for sensitive app '${appName}'${bundleId ? ` (${bundleId})` : ""}.`,
    };
  }

  const matched =
    allowlist.includes(normalizedName) ||
    (normalizedBundle.length > 0 && allowlist.includes(normalizedBundle));

  if (!matched) {
    return {
      allowed: false,
      code: "APP_NOT_ALLOWLISTED",
      reason: `App '${appName}'${bundleId ? ` (${bundleId})` : ""} is not in MACOS_CONTROL_ALLOWLIST.`,
    };
  }

  return { allowed: true };
}

/**
 * Converts window-relative coordinates (relX, relY) into absolute screen coordinates
 * using the target window's current bounds. Rejects out-of-bounds coordinates by default
 * so input cannot spill outside the allowed window.
 */
export function resolveWindowCoordinates(
  bounds: WindowBounds,
  relX: number,
  relY: number,
  options: { allowOutOfBounds?: boolean } = {}
): { x: number; y: number } {
  if (bounds.width <= 0 || bounds.height <= 0) {
    throw new Error(`Invalid window bounds: width=${bounds.width}, height=${bounds.height}`);
  }
  if (!Number.isFinite(relX) || !Number.isFinite(relY)) {
    throw new Error("Coordinates must be finite numbers.");
  }

  if (!options.allowOutOfBounds) {
    if (relX < 0 || relX > bounds.width || relY < 0 || relY > bounds.height) {
      throw new Error(
        `Relative coordinates (${relX}, ${relY}) are outside window bounds (${bounds.width}x${bounds.height}).`
      );
    }
  }

  return {
    x: Math.round((bounds.x + relX) * 100) / 100,
    y: Math.round((bounds.y + relY) * 100) / 100,
  };
}
