import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { NativeBridgeError, runNativeBridge } from "../src/native-bridge.js";

const execFileAsync = promisify(execFile);
const BRIDGE_BIN = path.resolve(process.cwd(), "bin", "macos-control-bridge");

async function runBridge(
  args: string[],
  allowlist = "TextEdit",
  extraEnv: Record<string, string> = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(BRIDGE_BIN, args, {
      env: { ...process.env, MACOS_CONTROL_ALLOWLIST: allowlist, ...extraEnv },
      timeout: 10_000,
    });
    return { stdout, stderr, code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

describe("Native Swift bridge integration", () => {
  it("lists non-sensitive windows when MACOS_CONTROL_ALLOWLIST is empty, while action commands still deny", async () => {
    const res = await runBridge(["windows"], "");
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; windows: Array<{ appName: string }> };
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.windows));

    const focusRes = await runBridge(
      ["focus", "--bundle-id", "com.apple.TextEdit"],
      "",
      { MACOS_CONTROL_INPUT_MODE: "foreground" }
    );
    assert.equal(focusRes.code, 1);
    const err = JSON.parse(focusRes.stderr) as { ok: boolean; code: string };
    assert.equal(err.ok, false);
    assert.equal(err.code, "ALLOWLIST_EMPTY");
  });

  it("lists windows JSON when allowlist is configured", async () => {
    const res = await runBridge(["windows"], "TextEdit,Finder");
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; windows: unknown[] };
    assert.equal(parsed.ok, true);
    assert.ok(Array.isArray(parsed.windows));
  });

  it("rejects out-of-bounds window-relative mouse coordinates", async () => {
    const listRes = await runBridge(["windows"], "TextEdit,Finder");
    assert.equal(listRes.code, 0);
    const parsed = JSON.parse(listRes.stdout) as {
      ok: boolean;
      windows: Array<{ windowId: number; appName: string }>;
    };
    const allowlistedWindow = parsed.windows.find((w) => ["TextEdit", "Finder"].includes(w.appName));
    if (!allowlistedWindow) {
      return;
    }
    const targetId = allowlistedWindow.windowId;
    const res = await runBridge(
      [
        "mouse",
        "--action",
        "move",
        "--window-id",
        String(targetId),
        "--coord-space",
        "window",
        "--x",
        "-10",
        "--y",
        "10",
      ],
      "TextEdit,Finder",
      { MACOS_CONTROL_INPUT_MODE: "foreground" }
    );
    assert.equal(res.code, 1);
    const err = JSON.parse(res.stderr) as { ok: boolean; code: string };
    assert.equal(err.ok, false);
    assert.ok(["OUT_OF_BOUNDS", "ACCESSIBILITY_DENIED", "WINDOW_FOCUS_MISMATCH"].includes(err.code));
  });

  it("times out when bridge hangs and recovers on the next command", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mcu-hang-"));
    const hangScript = path.join(tmpDir, "hang-bridge.sh");
    writeFileSync(hangScript, "#!/usr/bin/env bash\nsleep 5\n", "utf8");
    chmodSync(hangScript, 0o755);

    const prevPath = process.env.MACOS_CONTROL_BRIDGE_PATH;
    const prevAllowlist = process.env.MACOS_CONTROL_ALLOWLIST;
    try {
      process.env.MACOS_CONTROL_BRIDGE_PATH = hangScript;
      process.env.MACOS_CONTROL_ALLOWLIST = "TextEdit";

      await assert.rejects(
        () => runNativeBridge(["windows"], { timeoutMs: 150 }),
        (err: unknown) => err instanceof NativeBridgeError && err.code === "NATIVE_EXEC_FAILED"
      );

      // Restore real bridge and verify subsequent command succeeds
      process.env.MACOS_CONTROL_BRIDGE_PATH = BRIDGE_BIN;
      const res = await runNativeBridge<{ ok: boolean; windows: unknown[] }>(["windows"]);
      assert.equal(res.ok, true);
      assert.ok(Array.isArray(res.windows));
    } finally {
      if (prevPath !== undefined) process.env.MACOS_CONTROL_BRIDGE_PATH = prevPath;
      else delete process.env.MACOS_CONTROL_BRIDGE_PATH;
      if (prevAllowlist !== undefined) process.env.MACOS_CONTROL_ALLOWLIST = prevAllowlist;
      else delete process.env.MACOS_CONTROL_ALLOWLIST;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("cancels bridge execution when AbortSignal aborts", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => runNativeBridge(["windows"], { signal: controller.signal }),
      (err: unknown) => err instanceof NativeBridgeError && err.code === "CANCELLED"
    );
  });

  it("blocks ax-action for non-allowlisted app windows", async () => {
    const listRes = await runBridge(["windows"], "Finder,TextEdit");
    assert.equal(listRes.code, 0);
    const parsed = JSON.parse(listRes.stdout) as {
      ok: boolean;
      windows: Array<{ windowId: number; appName: string }>;
    };
    const finderWin = parsed.windows.find((w) => w.appName === "Finder");
    if (!finderWin) {
      return;
    }
    const res = await runBridge(
      [
        "ax-action",
        "--window-id",
        String(finderWin.windowId),
        "--action",
        "press",
        "--ax-path",
        "0",
        "--expected-role",
        "AXWindow",
      ],
      "TextEdit"
    );
    assert.equal(res.code, 1);
    const err = JSON.parse(res.stderr) as { ok: boolean; code: string };
    assert.equal(err.ok, false);
    assert.ok(["APP_NOT_ALLOWLISTED", "ACCESSIBILITY_DENIED"].includes(err.code));
  });

  it("ignores debug-only flags in release bridge binary", async () => {
    const helper = spawn("swift", [
      "-e",
      `
      import AppKit
      let app = NSApplication.shared
      app.setActivationPolicy(.regular)
      let win = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 320, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
      win.title = "ReleaseGateTest"
      let tv = NSTextView(frame: NSRect(x: 10, y: 10, width: 300, height: 120))
      win.contentView?.addSubview(tv)
      win.makeKeyAndOrderFront(nil)
      win.makeFirstResponder(tv)
      app.activate(ignoringOtherApps: true)
      FileHandle.standardOutput.write(Data("READY:\\(win.windowNumber)\\n".utf8))
      app.run()
      `,
    ]);
    try {
      const winId = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Helper timeout")), 15_000);
        let buf = "";
        helper.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
      });
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const wRes = await runBridge(["windows"], "swift-frontend,swift");
        if (wRes.code === 0) {
          const parsedWins = JSON.parse(wRes.stdout) as { windows: Array<{ windowId: number }> };
          if (parsedWins.windows.some((w) => w.windowId === winId)) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }

      const { stdout } = await execFileAsync(
        BRIDGE_BIN,
        [
          "keyboard",
          "--action",
          "type_text",
          "--window-id",
          String(winId),
          "--text",
          "ReleaseGateCheck",
          "--force-cgevent",
          "true",
        ],
        {
          env: {
            ...process.env,
            MACOS_CONTROL_ALLOWLIST: "swift-frontend,swift",
            MACOS_CONTROL_INPUT_MODE: "foreground",
            MACOS_CONTROL_FORCE_CGEVENT: "1",
            MACOS_CONTROL_TEST_SKIP_AX_READBACK: "1",
          },
          timeout: 10_000,
        }
      );
      const parsed = JSON.parse(stdout) as { ok: boolean; method: string; verified: boolean };
      assert.equal(parsed.ok, true);
      assert.equal(parsed.method, "ax_selected_text");
      assert.equal(parsed.verified, true);
    } finally {
      helper.kill("SIGKILL");
    }
  });

  it("enforces background_strict policy in native bridge and blocks CLI elevation", async () => {
    const focusRes = await runBridge(["focus", "--app-name", "TextEdit"], "TextEdit");
    assert.equal(focusRes.code, 1);
    assert.equal((JSON.parse(focusRes.stderr) as { code: string }).code, "FOREGROUND_PERMISSION_REQUIRED");

    const elevateRes = await runBridge(
      ["focus", "--app-name", "TextEdit", "--input-mode", "foreground"],
      "TextEdit"
    );
    assert.equal(elevateRes.code, 1);
    assert.equal((JSON.parse(elevateRes.stderr) as { code: string }).code, "FOREGROUND_PERMISSION_REQUIRED");

    const mouseRes = await runBridge(
      ["mouse", "--action", "click", "--coord-space", "screen", "--x", "10", "--y", "10"],
      "TextEdit"
    );
    assert.equal(mouseRes.code, 1);
    assert.equal((JSON.parse(mouseRes.stderr) as { code: string }).code, "BACKGROUND_INPUT_UNSUPPORTED");

    const kbdRes = await runBridge(["keyboard", "--action", "type_text", "--text", "hi"], "TextEdit");
    assert.equal(kbdRes.code, 1);
    assert.equal((JSON.parse(kbdRes.stderr) as { code: string }).code, "BACKGROUND_INPUT_UNSUPPORTED");

    const compatRes = await runBridge(
      ["ax-action", "--window-id", "1", "--action", "press", "--ax-path", "0", "--expected-role", "AXWindow"],
      "TextEdit",
      { MACOS_CONTROL_INPUT_MODE: "background_compatible" }
    );
    assert.equal(compatRes.code, 1);
    assert.equal((JSON.parse(compatRes.stderr) as { code: string }).code, "BACKGROUND_INPUT_UNSUPPORTED");

    const fallbackRes = await runBridge(
      [
        "ax-action",
        "--window-id",
        "1",
        "--action",
        "press",
        "--ax-path",
        "0",
        "--expected-role",
        "AXWindow",
        "--coord-fallback",
        "true",
      ],
      "TextEdit"
    );
    assert.equal(fallbackRes.code, 1);
    assert.equal((JSON.parse(fallbackRes.stderr) as { code: string }).code, "FOREGROUND_PERMISSION_REQUIRED");

    const focusAxRes = await runBridge(
      ["ax-action", "--window-id", "1", "--action", "focus", "--ax-path", "0", "--expected-role", "AXWindow"],
      "TextEdit"
    );
    assert.equal(focusAxRes.code, 1);
    assert.equal((JSON.parse(focusAxRes.stderr) as { code: string }).code, "BACKGROUND_INPUT_UNSUPPORTED");

    const menuAxRes = await runBridge(
      ["ax-action", "--window-id", "1", "--action", "show_menu", "--ax-path", "0", "--expected-role", "AXWindow"],
      "TextEdit"
    );
    assert.equal(menuAxRes.code, 1);
    assert.equal((JSON.parse(menuAxRes.stderr) as { code: string }).code, "BACKGROUND_INPUT_UNSUPPORTED");
  });

  it("performs background ax-action on an unfocused test NSWindow without stealing focus", async () => {
    // Launch a harmless frontmost test window so the background target is genuinely unfocused
    const fgHelper = spawn("swift", [
      "-e",
      `
      import AppKit
      let app = NSApplication.shared
      app.setActivationPolicy(.regular)
      let win = NSWindow(contentRect: NSRect(x: 50, y: 50, width: 220, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
      win.title = "ForegroundHolderTest"
      win.makeKeyAndOrderFront(nil)
      app.activate(ignoringOtherApps: true)
      FileHandle.standardOutput.write(Data("FG_READY:\\(win.windowNumber)\\n".utf8))
      app.run()
      `,
    ]);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("FG helper timeout")), 15_000);
      let buf = "";
      fgHelper.stdout.on("data", (d: Buffer) => {
        buf += d.toString();
        if (buf.includes("FG_READY:")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    // Launch an unfocused background test window (.accessory / non-activating)
    const helper = spawn("swift", [
      "-e",
      `
      import AppKit
      class Target: NSObject {
          let label: NSTextField
          init(label: NSTextField) { self.label = label }
          @objc func onPress(_ sender: Any?) { label.stringValue = "CLICKED" }
      }
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      let win = NSWindow(contentRect: NSRect(x: 240, y: 240, width: 320, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
      win.title = "BackgroundP0Test"
      let tf = NSTextField(frame: NSRect(x: 10, y: 80, width: 280, height: 24))
      tf.stringValue = "init"
      let statusLabel = NSTextField(labelWithString: "IDLE")
      statusLabel.frame = NSRect(x: 10, y: 45, width: 120, height: 20)
      let target = Target(label: statusLabel)
      let btn = NSButton(title: "RunBg", target: target, action: #selector(Target.onPress(_:)))
      btn.frame = NSRect(x: 10, y: 10, width: 100, height: 28)
      win.contentView?.addSubview(tf)
      win.contentView?.addSubview(statusLabel)
      win.contentView?.addSubview(btn)
      win.orderBack(nil)
      FileHandle.standardOutput.write(Data("READY:\\(win.windowNumber)\\n".utf8))
      app.run()
      `,
    ]);
    try {
      const winId = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Helper timeout")), 15_000);
        let buf = "";
        helper.stdout.on("data", (d: Buffer) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
      });

      const deadline = Date.now() + 4000;
      let obs: { elements: Array<{ elementId: string; axPath: number[]; role: string; label: string }> } | null = null;
      while (Date.now() < deadline) {
        const obsRes = await runBridge(
          ["observe", "--window-id", String(winId), "--max-depth", "5", "--max-nodes", "50"],
          "swift-frontend,swift"
        );
        if (obsRes.code === 0) {
          obs = JSON.parse(obsRes.stdout) as {
            elements: Array<{ elementId: string; axPath: number[]; role: string; label: string }>;
          };
          if (obs.elements.some((e) => e.role === "AXTextField") && obs.elements.some((e) => e.role === "AXButton")) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.ok(obs, "observe_window should succeed on background test window");
      const textField = obs.elements.find((e) => e.role === "AXTextField");
      const button = obs.elements.find((e) => e.role === "AXButton" && e.label === "RunBg");
      assert.ok(textField, "AXTextField should be present");
      assert.ok(button, "AXButton RunBg should be present");

      const setRes = await runBridge(
        [
          "ax-action",
          "--window-id",
          String(winId),
          "--action",
          "set_value",
          "--ax-path",
          textField.axPath.join(","),
          "--expected-role",
          textField.role,
          "--text",
          "BgHello",
        ],
        "swift-frontend,swift"
      );
      assert.equal(setRes.code, 0, `set_value failed: ${setRes.stderr}`);
      const setParsed = JSON.parse(setRes.stdout) as {
        ok: boolean;
        resultCode: string;
        inputMode: string;
        verified: boolean;
        readBackValue: string;
      };
      assert.equal(setParsed.ok, true);
      assert.equal(setParsed.inputMode, "background_strict");
      assert.equal(setParsed.resultCode, "VERIFIED_SUCCESS");
      assert.equal(setParsed.verified, true);
      assert.equal(setParsed.readBackValue, "BgHello");

      const pressRes = await runBridge(
        [
          "ax-action",
          "--window-id",
          String(winId),
          "--action",
          "press",
          "--ax-path",
          button.axPath.join(","),
          "--expected-role",
          button.role,
        ],
        "swift-frontend,swift"
      );
      assert.equal(pressRes.code, 0, `press failed: ${pressRes.stderr}`);
      const pressParsed = JSON.parse(pressRes.stdout) as {
        ok: boolean;
        resultCode: string;
        inputMode: string;
      };
      assert.equal(pressParsed.ok, true);
      assert.equal(pressParsed.inputMode, "background_strict");
      assert.ok(["VERIFIED_SUCCESS", "ACTION_DISPATCHED_UNVERIFIED"].includes(pressParsed.resultCode));
    } finally {
      helper.kill("SIGKILL");
      fgHelper.kill("SIGKILL");
    }
  });
});
