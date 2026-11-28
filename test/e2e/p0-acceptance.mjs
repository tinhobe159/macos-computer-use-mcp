import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const val = await fn();
    if (val !== null && val !== undefined && val !== false) return val;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await sleep(intervalMs);
  }
}

async function runSwift(code) {
  const { stdout } = await execFileAsync("swift", ["-e", code], { timeout: 15_000 });
  return stdout.trim();
}

async function readWindowTextViaAX(pid, bounds) {
  return waitFor(async () => {
    const out = await runSwift(`
    import AppKit
    import ApplicationServices
    let app = AXUIElementCreateApplication(${pid})
    var winsRef: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &winsRef)
    let wins = (winsRef as? [AXUIElement]) ?? []
    func getStr(_ el: AXUIElement, _ attr: String) -> String? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
      return ref as? String
    }
    func getPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var pt = CGPoint.zero
      return AXValueGetValue(v as! AXValue, .cgPoint, &pt) ? pt : nil
    }
    func getSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var sz = CGSize.zero
      return AXValueGetValue(v as! AXValue, .cgSize, &sz) ? sz : nil
    }
    func findTextArea(_ el: AXUIElement) -> String? {
      if getStr(el, kAXRoleAttribute as String) == (kAXTextAreaRole as String) {
        return getStr(el, kAXValueAttribute as String) ?? ""
      }
      var childrenRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
         let children = childrenRef as? [AXUIElement] {
        for c in children {
          if let found = findTextArea(c) { return found }
        }
      }
      return nil
    }
    for w in wins {
      if let p = getPoint(w, kAXPositionAttribute as String),
         let s = getSize(w, kAXSizeAttribute as String),
         abs(Double(p.x) - ${bounds.x}) <= 2.0,
         abs(Double(p.y) - ${bounds.y}) <= 2.0,
         abs(Double(s.width) - ${bounds.width}) <= 2.0,
         abs(Double(s.height) - ${bounds.height}) <= 2.0 {
        print(findTextArea(w) ?? "")
        Foundation.exit(0)
      }
    }
    print("__WINDOW_NOT_FOUND__")
  `);
    return out === "__WINDOW_NOT_FOUND__" ? null : out;
  }, { timeoutMs: 2000, intervalMs: 40, label: "readWindowTextViaAX" });
}

async function findButtonBoundsViaAX(pid, windowTitle, buttonTitle) {
  const out = await runSwift(`
    import AppKit
    import ApplicationServices
    let app = AXUIElementCreateApplication(${pid})
    var winsRef: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &winsRef)
    let wins = (winsRef as? [AXUIElement]) ?? []
    func getStr(_ el: AXUIElement, _ attr: String) -> String? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
      return ref as? String
    }
    func getPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var pt = CGPoint.zero
      return AXValueGetValue(v as! AXValue, .cgPoint, &pt) ? pt : nil
    }
    func getSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var sz = CGSize.zero
      return AXValueGetValue(v as! AXValue, .cgSize, &sz) ? sz : nil
    }
    let targetTitle = ${JSON.stringify(buttonTitle)}
    func findBtn(_ el: AXUIElement) -> (CGPoint, CGSize)? {
      if getStr(el, kAXRoleAttribute as String) == (kAXButtonRole as String),
         getStr(el, kAXTitleAttribute as String) == targetTitle,
         let p = getPoint(el, kAXPositionAttribute as String),
         let s = getSize(el, kAXSizeAttribute as String) {
        return (p, s)
      }
      var childrenRef: CFTypeRef?
      if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
         let children = childrenRef as? [AXUIElement] {
        for c in children {
          if let found = findBtn(c) { return found }
        }
      }
      return nil
    }
    let winTitle = ${JSON.stringify(windowTitle)}
    for w in wins {
      if getStr(w, kAXTitleAttribute as String) == winTitle {
        if let (p, s) = findBtn(w) {
          print("{\\"x\\":\\(p.x),\\"y\\":\\(p.y),\\"width\\":\\(s.width),\\"height\\":\\(s.height)}")
          Foundation.exit(0)
        }
      }
    }
    print("NOT_FOUND")
  `);
  return out === "NOT_FOUND" ? null : JSON.parse(out);
}

async function raiseWindowViaAX(pid, bounds) {
  await runSwift(`
    import AppKit
    import ApplicationServices
    let app = AXUIElementCreateApplication(${pid})
    var winsRef: CFTypeRef?
    AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &winsRef)
    let wins = (winsRef as? [AXUIElement]) ?? []
    func getPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var pt = CGPoint.zero
      return AXValueGetValue(v as! AXValue, .cgPoint, &pt) ? pt : nil
    }
    func getSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
      var ref: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success,
            let v = ref, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
      var sz = CGSize.zero
      return AXValueGetValue(v as! AXValue, .cgSize, &sz) ? sz : nil
    }
    for w in wins {
      if let p = getPoint(w, kAXPositionAttribute as String),
         let s = getSize(w, kAXSizeAttribute as String),
         abs(Double(p.x) - ${bounds.x}) <= 2.0,
         abs(Double(p.y) - ${bounds.y}) <= 2.0,
         abs(Double(s.width) - ${bounds.width}) <= 2.0,
         abs(Double(s.height) - ${bounds.height}) <= 2.0 {
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
        break
      }
    }
  `);
}

async function clearWindowText(client, windowId, pid, bounds) {
  await client.callTool({
    name: "keyboard_action",
    arguments: { action: "key_press", windowId, key: "a", modifiers: ["cmd"] },
  });
  await client.callTool({
    name: "keyboard_action",
    arguments: { action: "key_press", windowId, key: "delete" },
  });
  if (pid && bounds) {
    await waitFor(async () => (await readWindowTextViaAX(pid, bounds)) === "", {
      timeoutMs: 2000,
      intervalMs: 30,
      label: `window ${windowId} text cleared`,
    });
  }
}

async function main() {
  const transport = new StdioClientTransport({
    command: "node",
    args: [path.resolve(process.cwd(), "dist", "index.js")],
    env: {
      ...process.env,
      MACOS_CONTROL_ALLOWLIST: "TextEdit",
    },
  });

  const client = new Client({ name: "p0-e2e-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  let createdIds = [];
  try {
    // Create ONLY two dedicated E2E documents and record their exact window IDs for cleanup
    const { stdout: idsOut } = await execFileAsync("osascript", [
      "-e",
      `tell application "TextEdit"
        activate
        make new document
        set winBackId to id of window 1
        set name of window 1 to "E2E-Back"
        set bounds of window 1 to {100, 100, 640, 500}
        make new document
        set winFrontId to id of window 1
        set name of window 1 to "E2E-Front"
        set bounds of window 1 to {220, 120, 760, 520}
        return (winFrontId as string) & "," & (winBackId as string)
      end tell`,
    ]);
    createdIds = idsOut
      .trim()
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    assert.equal(createdIds.length, 2, "Must create exactly 2 TextEdit windows");
    const [frontId, backId] = createdIds;

    const { frontWin, backWin } = await waitFor(async () => {
      const listRes = await client.callTool({ name: "list_windows", arguments: { appName: "TextEdit" } });
      if (listRes.isError) return null;
      const { windows } = JSON.parse(listRes.content[0].text);
      const f = windows.find((w) => w.windowId === frontId);
      const b = windows.find((w) => w.windowId === backId);
      if (!f || !b) return null;
      if (Math.abs(f.bounds.x - 220) > 2 || Math.abs(b.bounds.x - 100) > 2) return null;
      return { frontWin: f, backWin: b };
    }, { timeoutMs: 3000, label: "both TextEdit windows with settled bounds in list_windows" });

    // --- CASE 1: Capture -> raw PNG image_pixels -> MCP mouse_action click -> AX verify ---
    console.log("=== CASE 1: Capture -> image_pixels -> MCP mouse_action click -> AX verify ===");
    const findOpenRes = await client.callTool({
      name: "keyboard_action",
      arguments: {
        action: "key_press",
        windowId: frontWin.windowId,
        key: "f",
        modifiers: ["cmd"],
      },
    });
    assert.equal(Boolean(findOpenRes.isError), false);

    const doneBtnBefore = await waitFor(
      () => findButtonBoundsViaAX(frontWin.pid, "E2E-Front", "Done"),
      { timeoutMs: 3000, label: "Find bar 'Done' button to appear" }
    );

    const capRes = await client.callTool({
      name: "capture_window",
      arguments: { windowId: frontWin.windowId },
    });
    assert.equal(Boolean(capRes.isError), false);
    const imageItem = capRes.content.find((c) => c.type === "image");
    const metaItem = capRes.content.find((c) => c.type === "text");
    assert.ok(imageItem && metaItem);

    const pngBuf = Buffer.from(imageItem.data, "base64");
    const pngW = pngBuf.readUInt32BE(16);
    const pngH = pngBuf.readUInt32BE(20);
    const capMeta = JSON.parse(metaItem.text);
    assert.equal(pngW, capMeta.imageWidth);
    assert.equal(pngH, capMeta.imageHeight);

    const scaleX = pngW / capMeta.bounds.width;
    const scaleY = pngH / capMeta.bounds.height;
    const imgPixelX = Math.round((doneBtnBefore.x + doneBtnBefore.width / 2 - capMeta.bounds.x) * scaleX);
    const imgPixelY = Math.round((doneBtnBefore.y + doneBtnBefore.height / 2 - capMeta.bounds.y) * scaleY);

    // Pass raw PNG pixel coordinates directly to mouse_action with coordinateSpace='image_pixels'
    const clickRes = await client.callTool({
      name: "mouse_action",
      arguments: {
        action: "click",
        windowId: frontWin.windowId,
        coordinateSpace: "image_pixels",
        x: imgPixelX,
        y: imgPixelY,
      },
    });
    assert.equal(Boolean(clickRes.isError), false);

    await waitFor(
      async () => (await findButtonBoundsViaAX(frontWin.pid, "E2E-Front", "Done")) === null,
      { timeoutMs: 3000, label: "Find bar 'Done' button to close" }
    );
    const doneBtnAfter = await findButtonBoundsViaAX(frontWin.pid, "E2E-Front", "Done");
    console.log("Case 1:", {
      pngDimensions: `${pngW}x${pngH}`,
      scaleFactor: capMeta.scaleFactor,
      imgPixelTarget: { x: imgPixelX, y: imgPixelY },
      doneBtnBefore,
      doneBtnAfter,
    });
    assert.equal(doneBtnAfter, null, "Clicking 'Done' via image_pixels must close the Find bar");

    // --- CASE 2: Two TextEdit windows with different titles: type into background window, read both ---
    console.log("\n=== CASE 2: Type into background TextEdit window via AX, verify both windows ===");
    await raiseWindowViaAX(frontWin.pid, frontWin.bounds);
    const bgText = "TypedIntoBackgroundWindow!";
    const bgRes = await client.callTool({
      name: "keyboard_action",
      arguments: {
        action: "type_text",
        windowId: backWin.windowId,
        text: bgText,
      },
    });
    assert.equal(Boolean(bgRes.isError), false);
    const bgPayload = JSON.parse(bgRes.content[0].text);
    assert.equal(bgPayload.method, "ax_selected_text");
    assert.equal(bgPayload.verified, true);

    const backVal2 = await readWindowTextViaAX(backWin.pid, backWin.bounds);
    const frontVal2 = await readWindowTextViaAX(frontWin.pid, frontWin.bounds);
    console.log("Case 2:", { method: bgPayload.method, verified: bgPayload.verified, backVal2, frontVal2 });
    assert.equal(backVal2, bgText);
    assert.equal(frontVal2, "");

    // --- CASE 3: AX path: switch focus to another TextEdit window mid-call, 0 leaked chars, 20/20 ---
    console.log("\n=== CASE 3: AX path 500 chars with concurrent window switch (20/20) ===");
    const text500 = "A".repeat(500);
    for (let i = 1; i <= 20; i++) {
      await clearWindowText(client, backWin.windowId, backWin.pid, backWin.bounds);
      await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);

      const typePromise = client.callTool({
        name: "keyboard_action",
        arguments: {
          action: "type_text",
          windowId: backWin.windowId,
          text: text500,
        },
      });
      await raiseWindowViaAX(frontWin.pid, frontWin.bounds);
      const res = await typePromise;
      assert.equal(Boolean(res.isError), false);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.method, "ax_selected_text");

      const backVal = await readWindowTextViaAX(backWin.pid, backWin.bounds);
      const frontVal = await readWindowTextViaAX(frontWin.pid, frontWin.bounds);
      assert.equal(backVal, text500, `Iteration ${i}: back window must have exact 500 chars`);
      assert.equal(frontVal, "", `Iteration ${i}: front window must have 0 leaked chars`);
    }
    console.log("Case 3: 20/20 iterations passed with 0 leaked characters via ax_selected_text.");

    // --- CASE 4: type_text Vietnamese + emoji 20/20 consecutive times, read back via AX ---
    console.log("\n=== CASE 4: type_text Vietnamese + emoji 20/20 consecutive times ===");
    const viEmoji = "Xin chào Việt Nam! 🚀🎉";
    for (let i = 1; i <= 20; i++) {
      await clearWindowText(client, backWin.windowId, backWin.pid, backWin.bounds);
      const res = await client.callTool({
        name: "keyboard_action",
        arguments: {
          action: "type_text",
          windowId: backWin.windowId,
          text: viEmoji,
        },
      });
      assert.equal(Boolean(res.isError), false, `Iteration ${i} failed`);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.method, "ax_selected_text");
      assert.equal(payload.verified, true);

      const actual = await readWindowTextViaAX(backWin.pid, backWin.bounds);
      assert.equal(actual, viEmoji, `Iteration ${i}: expected exact Vietnamese + emoji`);
    }
    console.log("Case 4: 20/20 iterations matched exact Vietnamese + emoji via AX.");

    // --- CASE 5 & 6 require a -DDEBUG bridge binary because release binary ignores debug-only flags ---
    const debugTmpDir = mkdtempSync(path.join(os.tmpdir(), "mcu-debug-bridge-"));
    const debugBridgeBin = path.join(debugTmpDir, "macos-control-bridge-debug");
    await execFileAsync("swiftc", [
      "-DDEBUG",
      "-parse-as-library",
      "-framework", "AppKit",
      "-framework", "CoreGraphics",
      "-framework", "ApplicationServices",
      "-framework", "ScreenCaptureKit",
      path.resolve(process.cwd(), "native", "MacosControlBridge.swift"),
      "-o", debugBridgeBin,
    ], { timeout: 60_000 });

    try {
    // --- CASE 5: verified=false must NOT fall back to cgevent_unicode (no double-typing) ---
    console.log("\n=== CASE 5: verified=false does NOT fall back to cgevent_unicode ===");
    const unverifiedTransport = new StdioClientTransport({
      command: "node",
      args: [path.resolve(process.cwd(), "dist", "index.js")],
      env: {
        ...process.env,
        MACOS_CONTROL_ALLOWLIST: "TextEdit",
        MACOS_CONTROL_BRIDGE_PATH: debugBridgeBin,
        MACOS_CONTROL_TEST_SKIP_AX_READBACK: "1",
      },
    });
    const unverifiedClient = new Client({ name: "p0-e2e-unverified", version: "1.0.0" }, { capabilities: {} });
    await unverifiedClient.connect(unverifiedTransport);
    try {
      await clearWindowText(unverifiedClient, backWin.windowId, backWin.pid, backWin.bounds);
      const singleText = "NoDoubleTypeCheck";
      const noFallbackRes = await unverifiedClient.callTool({
        name: "keyboard_action",
        arguments: {
          action: "type_text",
          windowId: backWin.windowId,
          text: singleText,
        },
      });
      assert.equal(Boolean(noFallbackRes.isError), false);
      const noFallbackPayload = JSON.parse(noFallbackRes.content[0].text);
      const actualSingle = await readWindowTextViaAX(backWin.pid, backWin.bounds);
      console.log("Case 5:", {
        method: noFallbackPayload.method,
        verified: noFallbackPayload.verified,
        actualSingle,
      });
      assert.equal(noFallbackPayload.method, "ax_selected_text");
      assert.equal(noFallbackPayload.verified, false);
      assert.equal(actualSingle, singleText, "Must not double-type via CGEvent when verified is false");
    } finally {
      await unverifiedClient.close().catch(() => {});
    }

    // --- CASE 6: Force cgevent_unicode right after focus, Vietnamese + emoji 20/20 ---
    console.log("\n=== CASE 6: Forced cgevent_unicode Vietnamese + emoji 20/20 right after focus ===");
    const cgTransport = new StdioClientTransport({
      command: "node",
      args: [path.resolve(process.cwd(), "dist", "index.js")],
      env: {
        ...process.env,
        MACOS_CONTROL_ALLOWLIST: "TextEdit",
        MACOS_CONTROL_BRIDGE_PATH: debugBridgeBin,
        MACOS_CONTROL_FORCE_CGEVENT: "1",
      },
    });
    const cgClient = new Client({ name: "p0-e2e-cgevent", version: "1.0.0" }, { capabilities: {} });
    await cgClient.connect(cgTransport);
    try {
      for (let i = 1; i <= 20; i++) {
        await clearWindowText(cgClient, backWin.windowId, backWin.pid, backWin.bounds);
        // Switch focus to frontWin right before calling type_text on backWin
        await raiseWindowViaAX(frontWin.pid, frontWin.bounds);
        const res = await cgClient.callTool({
          name: "keyboard_action",
          arguments: {
            action: "type_text",
            windowId: backWin.windowId,
            text: viEmoji,
          },
        });
        assert.equal(Boolean(res.isError), false, `CGEvent iteration ${i} failed: ${res.content[0]?.text}`);
        const payload = JSON.parse(res.content[0].text);
        assert.equal(payload.method, "cgevent_unicode");

        const actual = await waitFor(async () => {
          const val = await readWindowTextViaAX(backWin.pid, backWin.bounds);
          return val === viEmoji ? val : null;
        }, { timeoutMs: 2000, intervalMs: 30, label: `CGEvent iteration ${i} AX readback` });
        assert.equal(actual, viEmoji, `CGEvent iteration ${i}: expected exact Vietnamese + emoji`);
      }
      console.log("Case 6: 20/20 iterations matched exact Vietnamese + emoji via forced cgevent_unicode.");
    } finally {
      await cgClient.close().catch(() => {});
    }
    } finally {
      rmSync(debugTmpDir, { recursive: true, force: true });
    }

    console.log("\nALL 6 REPO E2E ACCEPTANCE CASES PASSED!");
  } finally {
    await client.close().catch(() => {});
    // Close ONLY the documents/windows created by this E2E script
    for (const wid of createdIds) {
      await execFileAsync("osascript", [
        "-e",
        `tell application "TextEdit" to close window id ${wid} saving no`,
      ]).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("E2E ACCEPTANCE FAILED:", err);
  process.exit(1);
});
