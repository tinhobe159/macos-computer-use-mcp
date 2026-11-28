import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const execFileAsync = promisify(execFile);

function sleep(ms) {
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

async function main() {
  const transport = new StdioClientTransport({
    command: "node",
    args: [path.resolve(process.cwd(), "dist", "index.js")],
    env: {
      ...process.env,
      MACOS_CONTROL_ALLOWLIST: "TextEdit",
    },
  });

  const client = new Client({ name: "p2-e2e-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  let createdIds = [];
  try {
    const { stdout: idsOut } = await execFileAsync("osascript", [
      "-e",
      `tell application "TextEdit"
        activate
        make new document
        set winId to id of window 1
        set name of window 1 to "P2-AX-Test"
        set bounds of window 1 to {180, 140, 740, 540}
        return winId as string
      end tell`,
    ]);
    const winId = Number(idsOut.trim());
    assert.ok(Number.isInteger(winId) && winId > 0, "Must create TextEdit test window");
    createdIds.push(winId);

    // 1. Basic observe_window
    console.log("1. Testing observe_window on TextEdit...");
    const obs1 = await waitFor(async () => {
      const res = await client.callTool({ name: "observe_window", arguments: { windowId: winId } });
      if (res.isError) return null;
      const parsed = JSON.parse(res.content[0].text);
      return parsed.elements.some((e) => e.role === "AXTextArea") ? parsed : null;
    }, { timeoutMs: 3000, label: "observe_window AXTextArea" });
    assert.ok(obs1.snapshotId.startsWith("snap_"));
    assert.equal(obs1.windowId, winId);
    assert.ok(obs1.elements.length > 0);
    const textArea = obs1.elements.find((e) => e.role === "AXTextArea");
    assert.ok(textArea, "Must find AXTextArea in TextEdit window");
    console.log(`   PASS: snapshotId=${obs1.snapshotId}, nodes=${obs1.totalNodesReturned}, textArea=${textArea.elementId}`);

    // 2. Tree depth, node count, and payload byte limits
    console.log("2. Testing maxDepth, maxNodes, maxPayloadBytes limits...");
    const depthRes = await client.callTool({
      name: "observe_window",
      arguments: { windowId: winId, maxDepth: 1, maxNodes: 150 },
    });
    const depthObs = JSON.parse(depthRes.content[0].text);
    assert.equal(depthObs.truncated, true);
    assert.equal(depthObs.truncationReason, "max_depth");

    const nodesRes = await client.callTool({
      name: "observe_window",
      arguments: { windowId: winId, maxDepth: 6, maxNodes: 3 },
    });
    const nodesObs = JSON.parse(nodesRes.content[0].text);
    assert.equal(nodesObs.totalNodesReturned, 3);
    assert.equal(nodesObs.truncated, true);
    assert.equal(nodesObs.truncationReason, "max_nodes");

    const bytesRes = await client.callTool({
      name: "observe_window",
      arguments: { windowId: winId, maxDepth: 6, maxNodes: 150, maxPayloadBytes: 4096 },
    });
    const bytesText = bytesRes.content[0].text;
    const bytesObs = JSON.parse(bytesText);
    assert.ok(Buffer.byteLength(bytesText, "utf8") <= 4096, "Payload must respect maxPayloadBytes");
    assert.equal(bytesObs.truncated, true);
    assert.equal(bytesObs.truncationReason, "max_payload_bytes");
    console.log("   PASS: maxDepth, maxNodes, and maxPayloadBytes limits enforced");

    // 3. Stale snapshot protection (obs1 was superseded by depthObs/nodesObs/bytesObs)
    console.log("3. Testing stale snapshot protection...");
    const staleSnapRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obs1.snapshotId,
        elementId: textArea.elementId,
        action: "focus",
      },
    });
    assert.equal(Boolean(staleSnapRes.isError), true);
    const staleSnapPayload = JSON.parse(staleSnapRes.content[0].text);
    assert.equal(staleSnapPayload.status, "failed");
    assert.equal(staleSnapPayload.code, "STALE_SNAPSHOT");
    console.log("   PASS: Superseded snapshotId rejected with STALE_SNAPSHOT");

    // 4. Semantic set_value with read-back verification
    console.log("4. Testing semantic ax_action set_value + read-back verification...");
    const obsFresh = JSON.parse(
      (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
    );
    const freshTextArea = obsFresh.elements.find((e) => e.role === "AXTextArea");
    assert.ok(freshTextArea);

    const testText = "Phase 2 AX Semantic Input 🚀 Tiếng Việt";
    const setValRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obsFresh.snapshotId,
        elementId: freshTextArea.elementId,
        action: "set_value",
        text: testText,
      },
    });
    assert.equal(Boolean(setValRes.isError), false);
    const setValPayload = JSON.parse(setValRes.content[0].text);
    assert.equal(setValPayload.status, "verified");
    assert.equal(setValPayload.verified, true);
    assert.equal(setValPayload.readBackValue, testText);
    console.log(`   PASS: status=${setValPayload.status}, method=${setValPayload.method}`);

    // 5. Semantic press on Find bar 'Done' button via AXPress
    console.log("5. Testing semantic ax_action press on Find bar 'Done' button...");
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "key_press", windowId: winId, key: "f", modifiers: ["cmd"] },
    });

    const obsWithFind = await waitFor(async () => {
      const parsed = JSON.parse(
        (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
      );
      return parsed.elements.find((e) => e.role === "AXButton" && e.label === "Done") ? parsed : null;
    }, { timeoutMs: 3000, label: "Find bar 'Done' button to appear" });
    const doneBtn = obsWithFind.elements.find((e) => e.role === "AXButton" && e.label === "Done");
    assert.ok(doneBtn, "Find bar 'Done' button must be discovered by observe_window");

    const pressRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obsWithFind.snapshotId,
        elementId: doneBtn.elementId,
        action: "press",
      },
    });
    assert.equal(Boolean(pressRes.isError), false);
    const pressPayload = JSON.parse(pressRes.content[0].text);
    assert.equal(pressPayload.method, "ax_action");
    assert.ok(["action_sent", "verified"].includes(pressPayload.status));

    await waitFor(async () => {
      const parsed = JSON.parse(
        (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
      );
      return !parsed.elements.find((e) => e.role === "AXButton" && e.label === "Done");
    }, { timeoutMs: 3000, label: "Find bar 'Done' button to close" });
    console.log(`   PASS: Done button pressed via ${pressPayload.method} (status=${pressPayload.status})`);

    // 6. Stale target protection when UI changes without re-observing
    console.log("6. Testing STALE_TARGET when UI disappears before ax_action...");
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "key_press", windowId: winId, key: "f", modifiers: ["cmd"] },
    });
    const obsFind2 = await waitFor(async () => {
      const parsed = JSON.parse(
        (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
      );
      return parsed.elements.find((e) => e.role === "AXButton" && e.label === "Done") ? parsed : null;
    }, { timeoutMs: 3000, label: "Find bar 'Done' button for Case 6" });
    const doneBtn2 = obsFind2.elements.find((e) => e.role === "AXButton" && e.label === "Done");
    assert.ok(doneBtn2);
    // Close Find bar with Escape without re-observing
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "key_press", windowId: winId, key: "escape" },
    });
    await waitFor(async () => {
      const { stdout } = await execFileAsync("swift", [
        "-e",
        `import AppKit; import ApplicationServices
         let pid = ${obsFind2.elements[0] ? "NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == \"com.apple.TextEdit\" })?.processIdentifier ?? 0" : "0"}
         let app = AXUIElementCreateApplication(pid)
         var ref: CFTypeRef?; AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &ref)
         func hasDone(_ el: AXUIElement) -> Bool {
           var r: CFTypeRef?; var t: CFTypeRef?
           if AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &r) == .success, r as? String == "AXButton",
              AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &t) == .success, t as? String == "Done" { return true }
           var ch: CFTypeRef?
           if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &ch) == .success, let arr = ch as? [AXUIElement] {
             for c in arr { if hasDone(c) { return true } }
           }
           return false
         }
         let wins = (ref as? [AXUIElement]) ?? []
         print(wins.contains(where: { hasDone($0) }) ? "OPEN" : "CLOSED")`,
      ]);
      return stdout.trim() === "CLOSED";
    }, { timeoutMs: 3000, label: "Find bar closed before stale target call" });

    const staleTargetRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obsFind2.snapshotId,
        elementId: doneBtn2.elementId,
        action: "press",
      },
    });
    assert.equal(Boolean(staleTargetRes.isError), true);
    const staleTargetPayload = JSON.parse(staleTargetRes.content[0].text);
    assert.equal(staleTargetPayload.status, "failed");
    assert.equal(staleTargetPayload.code, "STALE_TARGET");
    console.log("   PASS: Disappeared UI element rejected with STALE_TARGET");

    // 7. Coordinate fallback vs strict AX-only
    console.log("7. Testing coordinateFallback=false vs coordinateFallback=true...");
    const obsFallback = JSON.parse(
      (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
    );
    const areaEl = obsFallback.elements.find((e) => e.role === "AXTextArea");
    assert.ok(areaEl);

    const strictRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obsFallback.snapshotId,
        elementId: areaEl.elementId,
        action: "press",
        coordinateFallback: false,
      },
    });
    assert.equal(Boolean(strictRes.isError), true);
    const strictPayload = JSON.parse(strictRes.content[0].text);
    assert.equal(strictPayload.status, "failed");
    assert.equal(strictPayload.code, "AX_ACTION_UNSUPPORTED");

    const fallbackRes = await client.callTool({
      name: "ax_action",
      arguments: {
        snapshotId: obsFallback.snapshotId,
        elementId: areaEl.elementId,
        action: "press",
        coordinateFallback: true,
      },
    });
    assert.equal(Boolean(fallbackRes.isError), false);
    const fallbackPayload = JSON.parse(fallbackRes.content[0].text);
    assert.equal(fallbackPayload.method, "coordinate_fallback");
    assert.equal(fallbackPayload.status, "action_sent");
    console.log("   PASS: coordinateFallback=false failed cleanly; coordinateFallback=true fell back to click");

    // 8. Allowlist enforcement on observe_window / ax_action for non-allowlisted app (self-contained, no SKIP)
    console.log("8. Testing non-allowlisted app rejection (self-contained window)...");
    const nonAllowHelper = spawn("swift", [
      "-e",
      `
      import AppKit
      let app = NSApplication.shared
      app.setActivationPolicy(.regular)
      let win = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 280, height: 120), styleMask: [.titled], backing: .buffered, defer: false)
      win.title = "P2-NonAllowlisted"
      win.makeKeyAndOrderFront(nil)
      FileHandle.standardOutput.write(Data("READY:\\(win.windowNumber)\\n".utf8))
      app.run()
      `,
    ]);
    try {
      const nonAllowWinId = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Non-allowlisted helper timeout")), 15_000);
        let buf = "";
        nonAllowHelper.stdout.on("data", (d) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
      });
      const blockedObs = await waitFor(async () => {
        const r = await client.callTool({
          name: "observe_window",
          arguments: { windowId: nonAllowWinId },
        });
        return r.isError && r.content[0].text.includes("APP_NOT_ALLOWLISTED") ? r : null;
      }, { timeoutMs: 3000, label: "APP_NOT_ALLOWLISTED on non-allowlisted window" });
      assert.equal(Boolean(blockedObs.isError), true);
      console.log(`   PASS: Non-allowlisted window (${nonAllowWinId}) rejected with APP_NOT_ALLOWLISTED`);
    } finally {
      nonAllowHelper.kill("SIGKILL");
    }

    // 9. Password field (NSSecureTextField / AXSecureTextField) must redact value completely
    console.log("9. Testing password field (NSSecureTextField) redacts value completely...");
    const secret = "SuperSecretPassword123!";
    const pwHelper = spawn("swift", [
      "-e",
      `
      import AppKit
      let app = NSApplication.shared
      app.setActivationPolicy(.regular)
      let win = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 320, height: 140), styleMask: [.titled, .closable], backing: .buffered, defer: false)
      win.title = "P2-Password-Test"
      let sec = NSSecureTextField(frame: NSRect(x: 20, y: 50, width: 260, height: 24))
      sec.stringValue = "${secret}"
      win.contentView?.addSubview(sec)
      win.makeKeyAndOrderFront(nil)
      app.activate(ignoringOtherApps: true)
      FileHandle.standardOutput.write(Data("READY:\\(win.windowNumber)\\n".utf8))
      app.run()
      `,
    ]);
    try {
      const pwWinId = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Password helper timeout")), 15_000);
        let buf = "";
        pwHelper.stdout.on("data", (d) => {
          buf += d.toString();
          const m = buf.match(/READY:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolve(Number(m[1]));
          }
        });
        pwHelper.stderr.on("data", () => {});
      });

      const pwTransport = new StdioClientTransport({
        command: "node",
        args: [path.resolve(process.cwd(), "dist", "index.js")],
        env: { ...process.env, MACOS_CONTROL_ALLOWLIST: "swift-frontend,swift" },
      });
      const pwClient = new Client({ name: "p2-pw-client", version: "1.0.0" }, { capabilities: {} });
      await pwClient.connect(pwTransport);
      try {
        const pwObs = await waitFor(async () => {
          const r = await pwClient.callTool({ name: "observe_window", arguments: { windowId: pwWinId } });
          if (r.isError) return null;
          const p = JSON.parse(r.content[0].text);
          return p.elements.some((e) => e.subrole === "AXSecureTextField" || e.role === "AXSecureTextField") ? p : null;
        }, { timeoutMs: 3000, label: "AXSecureTextField in observe_window" });
        const secEl = pwObs.elements.find((e) => e.subrole === "AXSecureTextField" || e.role === "AXSecureTextField");
        assert.ok(secEl, "Must find AXSecureTextField in password test window");
        assert.equal(secEl.value, undefined, "AXSecureTextField value MUST be redacted (undefined) to avoid leaking secret or length");
        console.log(`   PASS: AXSecureTextField value is redacted (value=${secEl.value})`);
      } finally {
        await pwClient.close().catch(() => {});
      }
    } finally {
      pwHelper.kill("SIGKILL");
    }

    // 10. Occlusion guard: coordinateFallback and mouse_action (click, drag, scroll) must reject occluded windows
    //     and the covering window must receive 0 clicks and 0 scroll events.
    console.log("10. Testing occlusion guard on coordinateFallback + mouse_action (click, drag, scroll)...");
    const obsOcc = JSON.parse(
      (await client.callTool({ name: "observe_window", arguments: { windowId: winId } })).content[0].text
    );
    const occArea = obsOcc.elements.find((e) => e.role === "AXTextArea");
    assert.ok(occArea && occArea.bounds);

    let clicksOnCoveringWindow = 0;
    let scrollsOnCoveringWindow = 0;
    const occHelper = spawn("swift", [
      "-e",
      `
      import AppKit
      let app = NSApplication.shared
      app.setActivationPolicy(.accessory)
      let primaryH = NSScreen.screens.first?.frame.height ?? 1050
      let cocoaY = primaryH - ${occArea.bounds.y} - ${occArea.bounds.height}
      let win = NSWindow(contentRect: NSRect(x: ${occArea.bounds.x}, y: cocoaY, width: ${occArea.bounds.width}, height: ${occArea.bounds.height}), styleMask: [.borderless], backing: .buffered, defer: false)
      win.level = .floating
      win.backgroundColor = NSColor.systemRed.withAlphaComponent(0.5)
      win.orderFrontRegardless()
      NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { ev in
        FileHandle.standardOutput.write(Data("CLICK_RECEIVED\\n".utf8))
        return ev
      }
      NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { ev in
        FileHandle.standardOutput.write(Data("SCROLL_RECEIVED\\n".utf8))
        return ev
      }
      FileHandle.standardOutput.write(Data("READY\\n".utf8))
      app.run()
      `,
    ]);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Occlusion helper timeout")), 15_000);
        let buf = "";
        occHelper.stdout.on("data", (d) => {
          const chunk = d.toString();
          buf += chunk;
          if (chunk.includes("CLICK_RECEIVED")) {
            clicksOnCoveringWindow += 1;
          }
          if (chunk.includes("SCROLL_RECEIVED")) {
            scrollsOnCoveringWindow += 1;
          }
          if (buf.includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      await waitFor(async () => {
        const r = await client.callTool({
          name: "ax_action",
          arguments: {
            snapshotId: obsOcc.snapshotId,
            elementId: occArea.elementId,
            action: "press",
            coordinateFallback: true,
          },
        });
        return Boolean(r.isError) && r.content[0].text.includes("WINDOW_OCCLUDED") ? r : null;
      }, { timeoutMs: 3000, label: "coordinateFallback WINDOW_OCCLUDED" });

      const mouseClickOcc = await client.callTool({
        name: "mouse_action",
        arguments: {
          action: "click",
          windowId: winId,
          coordinateSpace: "window",
          x: 100,
          y: 120,
        },
      });
      assert.equal(Boolean(mouseClickOcc.isError), true);
      assert.ok(mouseClickOcc.content[0].text.includes("WINDOW_OCCLUDED"), mouseClickOcc.content[0].text);

      const mouseDragOcc = await client.callTool({
        name: "mouse_action",
        arguments: {
          action: "drag",
          windowId: winId,
          coordinateSpace: "window",
          x: 100,
          y: 120,
          endX: 180,
          endY: 160,
        },
      });
      assert.equal(Boolean(mouseDragOcc.isError), true);
      assert.ok(mouseDragOcc.content[0].text.includes("WINDOW_OCCLUDED"), mouseDragOcc.content[0].text);

      const mouseScrollOcc = await client.callTool({
        name: "mouse_action",
        arguments: {
          action: "scroll",
          windowId: winId,
          coordinateSpace: "window",
          x: 100,
          y: 120,
          deltaY: -120,
        },
      });
      assert.equal(Boolean(mouseScrollOcc.isError), true);
      assert.ok(mouseScrollOcc.content[0].text.includes("WINDOW_OCCLUDED"), mouseScrollOcc.content[0].text);

      assert.equal(clicksOnCoveringWindow, 0, "Covering floating window must receive 0 clicks");
      assert.equal(scrollsOnCoveringWindow, 0, "Covering floating window must receive 0 scroll events");
      console.log("   PASS: coordinateFallback, mouse_action click, drag, and scroll all rejected with WINDOW_OCCLUDED (0 clicks, 0 scrolls on covering window)");
    } finally {
      occHelper.kill("SIGKILL");
    }

    console.log("\nALL PHASE 2 ACCESSIBILITY E2E TESTS PASSED!");
  } finally {
    await client.close().catch(() => {});
    for (const wid of createdIds) {
      await execFileAsync("osascript", [
        "-e",
        `tell application "TextEdit" to close window id ${wid} saving no`,
      ]).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("PHASE 2 E2E FAILED:", err);
  process.exit(1);
});
