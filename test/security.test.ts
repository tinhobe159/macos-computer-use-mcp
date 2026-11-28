import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkAppAccess,
  checkInputPolicy,
  isBlockedApp,
  parseAllowlist,
  resolveTrustedInputMode,
  resolveWindowCoordinates,
} from "../src/security.js";

describe("parseAllowlist", () => {
  it("returns empty array when undefined or whitespace", () => {
    assert.deepEqual(parseAllowlist(undefined), []);
    assert.deepEqual(parseAllowlist(""), []);
    assert.deepEqual(parseAllowlist("  ,  , "), []);
  });

  it("normalizes entries to trimmed lowercase", () => {
    assert.deepEqual(parseAllowlist(" TextEdit , com.apple.iphonesimulator , Safari "), [
      "textedit",
      "com.apple.iphonesimulator",
      "safari",
    ]);
  });
});

describe("isBlockedApp & checkAppAccess", () => {
  it("denies all apps when allowlist is empty", () => {
    const res = checkAppAccess("TextEdit", "com.apple.TextEdit", []);
    assert.equal(res.allowed, false);
    assert.equal(res.code, "ALLOWLIST_EMPTY");
  });

  it("blocks sensitive apps even if explicitly included in allowlist", () => {
    const allowlist = ["terminal", "iterm2", "warp", "ghostty", "keychain access", "system settings", "com.apple.terminal"];
    assert.equal(isBlockedApp("Terminal", "com.apple.Terminal"), true);
    assert.equal(isBlockedApp("iTerm2", "com.googlecode.iterm2"), true);
    assert.equal(isBlockedApp("Warp", "dev.warp.Warp-Stable"), true);
    assert.equal(isBlockedApp("Ghostty", "com.mitchellh.ghostty"), true);
    assert.equal(isBlockedApp("Keychain Access", "com.apple.keychainaccess"), true);
    assert.equal(isBlockedApp("System Settings", "com.apple.systempreferences"), true);

    const terminalCheck = checkAppAccess("Terminal", "com.apple.Terminal", allowlist);
    assert.equal(terminalCheck.allowed, false);
    assert.equal(terminalCheck.code, "SENSITIVE_APP_BLOCKED");
  });

  it("allows apps matching by appName or bundleId (case-insensitive)", () => {
    const allowlist = ["textedit", "com.apple.iphonesimulator"];
    assert.equal(checkAppAccess("TextEdit", "com.apple.TextEdit", allowlist).allowed, true);
    assert.equal(checkAppAccess("Simulator", "com.apple.iphonesimulator", allowlist).allowed, true);
  });

  it("rejects non-allowlisted apps", () => {
    const allowlist = ["textedit"];
    const res = checkAppAccess("Finder", "com.apple.finder", allowlist);
    assert.equal(res.allowed, false);
    assert.equal(res.code, "APP_NOT_ALLOWLISTED");
  });
});

describe("resolveWindowCoordinates", () => {
  const bounds = { x: 100, y: 200, width: 800, height: 600 };

  it("converts relative window coordinates to absolute screen coordinates", () => {
    assert.deepEqual(resolveWindowCoordinates(bounds, 50, 75), { x: 150, y: 275 });
    assert.deepEqual(resolveWindowCoordinates(bounds, 0, 0), { x: 100, y: 200 });
    assert.deepEqual(resolveWindowCoordinates(bounds, 800, 600), { x: 900, y: 800 });
  });

  it("rejects out-of-bounds relative coordinates by default", () => {
    assert.throws(() => resolveWindowCoordinates(bounds, -1, 10), /outside window bounds/);
    assert.throws(() => resolveWindowCoordinates(bounds, 801, 10), /outside window bounds/);
    assert.throws(() => resolveWindowCoordinates(bounds, 10, 601), /outside window bounds/);
  });

  it("rejects invalid window bounds", () => {
    assert.throws(() => resolveWindowCoordinates({ x: 0, y: 0, width: 0, height: 100 }, 0, 0), /Invalid window bounds/);
  });
});

describe("resolveTrustedInputMode & checkInputPolicy", () => {
  it("defaults to background_strict when unset or invalid", () => {
    assert.equal(resolveTrustedInputMode(undefined), "background_strict");
    assert.equal(resolveTrustedInputMode(""), "background_strict");
    assert.equal(resolveTrustedInputMode("unknown_mode"), "background_strict");
    assert.equal(resolveTrustedInputMode("background_compatible"), "background_compatible");
    assert.equal(resolveTrustedInputMode("foreground"), "foreground");
  });

  it("blocks agent elevation to foreground via tool arguments", () => {
    const res = checkInputPolicy({
      trustedMode: "background_strict",
      requiresForeground: false,
      requestedMode: "foreground",
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, "FOREGROUND_PERMISSION_REQUIRED");
  });

  it("blocks coordinateFallback and foreground actions in background_strict", () => {
    const fallbackRes = checkInputPolicy({
      trustedMode: "background_strict",
      coordinateFallback: true,
    });
    assert.equal(fallbackRes.allowed, false);
    assert.equal(fallbackRes.code, "FOREGROUND_PERMISSION_REQUIRED");

    const fgRes = checkInputPolicy({
      trustedMode: "background_strict",
      requiresForeground: true,
    });
    assert.equal(fgRes.allowed, false);
    assert.equal(fgRes.code, "FOREGROUND_PERMISSION_REQUIRED");

    const axRes = checkInputPolicy({
      trustedMode: "background_strict",
      requiresForeground: false,
      coordinateFallback: false,
    });
    assert.equal(axRes.allowed, true);
    assert.equal(axRes.effectiveMode, "background_strict");
  });

  it("rejects reserved background_compatible mode in P0", () => {
    const res = checkInputPolicy({
      trustedMode: "background_compatible",
      requiresForeground: false,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.code, "BACKGROUND_INPUT_UNSUPPORTED");
  });

  it("allows foreground actions only when trustedMode is foreground", () => {
    const res = checkInputPolicy({
      trustedMode: "foreground",
      requiresForeground: true,
      coordinateFallback: true,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.effectiveMode, "foreground");
  });
});
