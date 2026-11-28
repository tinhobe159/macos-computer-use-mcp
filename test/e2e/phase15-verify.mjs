import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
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

async function runSwift(code) {
  const { stdout } = await execFileAsync("swift", ["-e", code], { timeout: 20_000 });
  return stdout.trim();
}

async function readWindowTextViaAX(pid, bounds) {
  return runSwift(`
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
    env: { ...process.env, MACOS_CONTROL_ALLOWLIST: "TextEdit" },
  });
  const client = new Client({ name: "phase15-verify", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  let createdIds = [];
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mcu-p15-"));

  try {
    const { stdout: idsOut } = await execFileAsync("osascript", [
      "-e",
      `tell application "TextEdit"
        activate
        make new document
        set winBackId to id of window 1
        set name of window 1 to "P15-Back"
        set bounds of window 1 to {120, 120, 620, 480}
        make new document
        set winFrontId to id of window 1
        set name of window 1 to "P15-Front"
        set bounds of window 1 to {260, 160, 760, 520}
        return (winFrontId as string) & "," & (winBackId as string)
      end tell`,
    ]);
    createdIds = idsOut.trim().split(",").map((s) => Number(s.trim()));
    const [frontId, backId] = createdIds;
    const { frontWin, backWin } = await waitFor(async () => {
      const listRes = await client.callTool({ name: "list_windows", arguments: { appName: "TextEdit" } });
      if (listRes.isError) return null;
      const { windows } = JSON.parse(listRes.content[0].text);
      const f = windows.find((w) => w.windowId === frontId);
      const b = windows.find((w) => w.windowId === backId);
      if (!f || !b) return null;
      if (Math.abs(f.bounds.x - 260) > 2 || Math.abs(b.bounds.x - 120) > 2) return null;
      return { frontWin: f, backWin: b };
    }, { timeoutMs: 3000, label: "both P15 windows with settled bounds in list_windows" });

    // 1. Multiline + Vietnamese + Emoji + Long text
    console.log("1. Testing multiline + Vietnamese + emoji + long text...");
    const multilineVi = [
      "Dòng 1: Xin chào Việt Nam 🇻🇳🚀",
      "Dòng 2: Kiểm tra ký tự đặc biệt — € £ ¥ • © ® ™",
      "Dòng 3: " + "Tiếng Việt có dấu ă â đ ê ô ơ ư ế ồ ử ữ ệ ".repeat(40) + "[HẾT]",
    ].join("\n");
    await clearWindowText(client, backWin.windowId, backWin.pid, backWin.bounds);
    const typeLongRes = await client.callTool({
      name: "keyboard_action",
      arguments: { action: "type_text", windowId: backWin.windowId, text: multilineVi },
    });
    assert.equal(Boolean(typeLongRes.isError), false);
    const typeLongMeta = JSON.parse(typeLongRes.content[0].text);
    assert.equal(typeLongMeta.verified, true);
    const actualBack = await readWindowTextViaAX(backWin.pid, backWin.bounds);
    const actualFront = await readWindowTextViaAX(frontWin.pid, frontWin.bounds);
    assert.equal(actualBack, multilineVi);
    assert.equal(actualFront, "");
    console.log("   PASS: length=" + multilineVi.length + ", method=" + typeLongMeta.method);

    // 2. Clipboard preservation: plain text, RTF, PNG image, file URL
    console.log("2. Testing clipboard preservation (text, RTF, PNG image, file URL)...");
    const dummyFile = path.join(tmpDir, "sample.txt");
    writeFileSync(dummyFile, "hello file", "utf8");

    // 2a. Plain text
    await runSwift(`
      import AppKit
      let pb = NSPasteboard.general
      pb.clearContents()
      pb.setString("Preserved Plain Text 🎉", forType: .string)
    `);
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "paste_text", windowId: frontWin.windowId, text: "PastedOverText", pasteDelayMs: 250 },
    });
    const pbAfterText = await runSwift(`import AppKit; print(NSPasteboard.general.string(forType: .string) ?? "")`);
    assert.equal(pbAfterText, "Preserved Plain Text 🎉");
    console.log("   PASS 2a: plain text preserved");

    // 2b. Rich Text (RTF)
    await runSwift(`
      import AppKit
      let pb = NSPasteboard.general
      pb.clearContents()
      let attr = NSAttributedString(string: "RichTextBold", attributes: [.font: NSFont.boldSystemFont(ofSize: 14)])
      let rtfData = try! attr.data(from: NSRange(location: 0, length: attr.length), documentAttributes: [.documentType: NSAttributedString.DocumentType.rtf])
      pb.setData(rtfData, forType: .rtf)
      pb.setString("RichTextBold", forType: .string)
    `);
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "paste_text", windowId: frontWin.windowId, text: "PastedOverRTF", pasteDelayMs: 250 },
    });
    const pbHasRtf = await runSwift(`import AppKit; print(NSPasteboard.general.data(forType: .rtf) != nil)`);
    const pbRtfStr = await runSwift(`import AppKit; print(NSPasteboard.general.string(forType: .string) ?? "")`);
    assert.equal(pbHasRtf, "true");
    assert.equal(pbRtfStr, "RichTextBold");
    console.log("   PASS 2b: RTF rich text preserved");

    // 2c. PNG image
    await runSwift(`
      import AppKit
      let pb = NSPasteboard.general
      pb.clearContents()
      let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 8, pixelsHigh: 8, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
      let png = rep.representation(using: .png, properties: [:])!
      pb.setData(png, forType: .png)
    `);
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "paste_text", windowId: frontWin.windowId, text: "PastedOverPNG", pasteDelayMs: 250 },
    });
    const pbPngBytes = await runSwift(`import AppKit; print(NSPasteboard.general.data(forType: .png)?.count ?? 0)`);
    assert.ok(Number(pbPngBytes) > 0, "PNG data must be preserved");
    console.log("   PASS 2c: PNG image preserved (" + pbPngBytes + " bytes)");

    // 2d. File URL
    await runSwift(`
      import AppKit
      let pb = NSPasteboard.general
      pb.clearContents()
      pb.writeObjects([NSURL(fileURLWithPath: ${JSON.stringify(dummyFile)})])
    `);
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    await client.callTool({
      name: "keyboard_action",
      arguments: { action: "paste_text", windowId: frontWin.windowId, text: "PastedOverFileURL", pasteDelayMs: 250 },
    });
    const pbFileUrl = await runSwift(`
      import AppKit
      let urls = NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: nil) as? [URL]
      print(urls?.first?.path ?? "")
    `);
    assert.equal(pbFileUrl, dummyFile);
    console.log("   PASS 2d: File URL preserved");

    // 3. Do NOT overwrite clipboard when user copies new content mid-paste
    console.log("3. Testing non-overwrite when user copies new content during paste_text...");
    await runSwift(`import AppKit; NSPasteboard.general.clearContents(); NSPasteboard.general.setString("InitialClip", forType: .string)`);
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    const pastePromise = client.callTool({
      name: "keyboard_action",
      arguments: { action: "paste_text", windowId: frontWin.windowId, text: "SlowPaste", pasteDelayMs: 700 },
    });
    await waitFor(
      async () => (await runSwift(`import AppKit; print(NSPasteboard.general.string(forType: .string) ?? "")`)) === "SlowPaste",
      { timeoutMs: 2000, intervalMs: 25, label: "paste_text to place SlowPaste on clipboard" }
    );
    await runSwift(`import AppKit; NSPasteboard.general.clearContents(); NSPasteboard.general.setString("UserCopiedNewContent", forType: .string)`);
    const pasteRes = await pastePromise;
    assert.equal(Boolean(pasteRes.isError), false);
    const pbAfterExternalCopy = await runSwift(`import AppKit; print(NSPasteboard.general.string(forType: .string) ?? "")`);
    assert.equal(pbAfterExternalCopy, "UserCopiedNewContent", "Must NOT overwrite user's newly copied clipboard content");
    console.log("   PASS: User's newly copied clipboard preserved");

    // 4. Concurrent input serialization
    console.log("4. Testing concurrent keyboard_action calls to two different windows...");
    await clearWindowText(client, frontWin.windowId, frontWin.pid, frontWin.bounds);
    await clearWindowText(client, backWin.windowId, backWin.pid, backWin.bounds);
    const [rFront, rBack] = await Promise.all([
      client.callTool({ name: "keyboard_action", arguments: { action: "type_text", windowId: frontWin.windowId, text: "CONCURRENT_FRONT_123" } }),
      client.callTool({ name: "keyboard_action", arguments: { action: "type_text", windowId: backWin.windowId, text: "CONCURRENT_BACK_456" } }),
    ]);
    assert.equal(Boolean(rFront.isError), false);
    assert.equal(Boolean(rBack.isError), false);
    const valF = await readWindowTextViaAX(frontWin.pid, frontWin.bounds);
    const valB = await readWindowTextViaAX(backWin.pid, backWin.bounds);
    assert.equal(valF, "CONCURRENT_FRONT_123");
    assert.equal(valB, "CONCURRENT_BACK_456");
    console.log("   PASS: Concurrent input serialized cleanly without cross-window bleed");

    console.log("\nPHASE 1.5 EXTRA VERIFICATION PASSED!");
  } finally {
    await client.close().catch(() => {});
    for (const wid of createdIds) {
      await execFileAsync("osascript", ["-e", `tell application "TextEdit" to close window id ${wid} saving no`]).catch(() => {});
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("PHASE 1.5 FAILED:", err);
  process.exit(1);
});
