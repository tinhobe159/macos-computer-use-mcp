#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CdpManager, resolveChromeBinaryPath } from "../dist/cdp.js";
import { NativeBridgeError } from "../dist/native-bridge.js";
import { createMacosControlServer } from "../dist/server.js";

const execFileAsync = promisify(execFile);

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx] * 100) / 100;
}

function summarizeLatencies(values, note) {
  if (values.length === 0) return { samples: 0, medianMs: null, p95Ms: null, ...(note ? { note } : {}) };
  return {
    samples: values.length,
    medianMs: percentile(values, 50),
    p95Ms: percentile(values, 95),
    ...(note ? { note } : {}),
  };
}

async function collectEnvironmentMetadata() {
  const { stdout: osVer } = await execFileAsync("sw_vers", ["-productVersion"]);
  const { stdout: osBuild } = await execFileAsync("sw_vers", ["-buildVersion"]);
  const { stdout: arch } = await execFileAsync("uname", ["-m"]);

  let browserName = "unavailable";
  let browserVersion = "unavailable";
  try {
    const bin = resolveChromeBinaryPath(true);
    browserName = path.basename(bin);
    const { stdout: bv } = await execFileAsync(bin, ["--version"], { timeout: 5000 });
    browserVersion = bv.trim();
  } catch {
    // keep unavailable
  }

  const { stdout: displayAndIme } = await execFileAsync(
    "swift",
    [
      "-e",
      `
      import AppKit
      import Carbon
      let screens = NSScreen.screens.map { s -> String in
        let f = s.frame
        return "\\(Int(f.width))x\\(Int(f.height))@\\(s.backingScaleFactor)x"
      }.joined(separator: ",")
      let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue()
      let ime = src.flatMap { TISGetInputSourceProperty($0, kTISPropertyLocalizedName) }.map { Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String } ?? "unknown"
      print("\\(screens)|\\(ime)")
      `,
    ],
    { timeout: 10_000 }
  );
  const [displays, ime] = displayAndIme.trim().split("|");

  return {
    os: `macOS ${osVer.trim()} (${osBuild.trim()})`,
    arch: arch.trim(),
    nodeVersion: process.version,
    browserName,
    browserVersion,
    displays,
    ime,
  };
}

function startContinuousDesktopMonitor() {
  const swiftCode = `
  import AppKit
  import CoreGraphics
  import Foundation
  setbuf(stdout, nil)
  while true {
    let app = NSWorkspace.shared.frontmostApplication
    let pid = app?.processIdentifier ?? -1
    let bundle = app?.bundleIdentifier ?? "unknown"
    let loc = CGEvent(source: nil)?.location ?? .zero
    let clip = NSPasteboard.general.changeCount
    print("\\(pid),\\(bundle),\\(Double(loc.x)),\\(Double(loc.y)),\\(clip)")
    Thread.sleep(forTimeInterval: 0.02)
  }
  `;
  const proc = spawn("swift", ["-e", swiftCode], { stdio: ["ignore", "pipe", "pipe"] });
  const samples = [];
  let buffer = "";
  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const parts = line.trim().split(",");
      if (parts.length === 5) {
        samples.push({
          pid: Number(parts[0]),
          bundleId: parts[1],
          mouseX: Number(parts[2]),
          mouseY: Number(parts[3]),
          clipCount: Number(parts[4]),
        });
      }
    }
  });

  return {
    async waitForBaseline(timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (samples.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (samples.length === 0) throw new Error("Continuous desktop monitor failed to produce baseline samples.");
      return samples[0];
    },
    stop() {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      return samples;
    },
  };
}

function startFixtureServer() {
  const html = `<!doctype html>
  <html><head><title>BenchFixture</title>
  <style>.hidden{display:none}</style></head><body>
    <span id="clock">0</span>
    <span id="status">IDLE</span>
    <span id="clicks">0</span>
    <div id="async-panel" class="hidden">ASYNC_DONE</div>
    <input id="inp" type="text" />
    <button id="btn" onclick="const c=document.getElementById('clicks'); c.textContent=String(Number(c.textContent)+1);">Click</button>
    <button id="async-btn" onclick="clearTimeout(window.__asyncT); window.__asyncT=setTimeout(()=>{ document.getElementById('async-panel').classList.remove('hidden'); }, 120);">Async</button>
    <button id="reset-async-btn" onclick="clearTimeout(window.__asyncT); document.getElementById('async-panel').classList.add('hidden');">ResetAsync</button>
    <button id="noop-btn">Noop</button>
    <div id="scr" style="height:80px;overflow:auto"><div style="height:400px">Tall</div></div>
    <script>
      let t = 0;
      setInterval(() => { t++; document.getElementById("clock").textContent = String(t); }, 25);
    </script>
  </body></html>`;

  return new Promise((resolve) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

async function startUnfocusedAxWindow() {
  const helper = spawn("swift", [
    "-e",
    `
    import AppKit
    class Target: NSObject {
      let label: NSTextField
      var count = 0
      init(label: NSTextField) { self.label = label }
      @objc func onPress(_ sender: Any?) {
        count += 1
        label.stringValue = "PRESSED_\\(count)"
      }
    }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let win = NSWindow(contentRect: NSRect(x: 240, y: 240, width: 320, height: 140), styleMask: [.titled], backing: .buffered, defer: false)
    win.title = "BenchAxWindow"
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

  const winId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("AX fixture helper timeout")), 15_000);
    let buf = "";
    helper.stdout.on("data", (d) => {
      buf += d.toString();
      const m = buf.match(/READY:(\d+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  return { winId, close: () => helper.kill("SIGKILL") };
}

async function runMockedDisconnectCheck() {
  const mgr = new CdpManager();
  let calls = 0;
  mgr.getSession = () => ({ sessionId: "cdp_mock", crashed: false, queue: Promise.resolve() });
  mgr.getConnection = async () => ({
    tabId: "tab_1",
    conn: {
      send: async (method) => {
        calls += 1;
        if (method === "Runtime.evaluate" && calls <= 2) {
          if (calls === 1) {
            return { result: { value: { url: "http://127.0.0.1/", title: "T", scrollX: 0, scrollY: 0, activeTag: "", activeValue: "", selectorValue: "", selectorScrollTop: 0, selectorScrollLeft: 0, isPasswordField: false } } };
          }
          return { result: { value: false } };
        }
        if (method === "Input.dispatchMouseEvent") return {};
        if (method === "Runtime.evaluate" && calls === 5) {
          return { result: { value: { url: "http://127.0.0.1/", title: "T", scrollX: 0, scrollY: 0, activeTag: "", activeValue: "", selectorValue: "", selectorScrollTop: 0, selectorScrollLeft: 0, isPasswordField: false } } };
        }
        throw new NativeBridgeError("CDP_DISCONNECTED", "Simulated in-flight disconnect");
      },
    },
  });
  const res = await mgr.act({
    action: "click",
    x: 10,
    y: 10,
    expectedOutcome: { mode: "state_transition", timeoutMs: 200, pollIntervalMs: 50, condition: { type: "element_visible", selector: "#done" } },
  });
  return res.verificationStatus === "inconclusive" && res.resultCode === "ACTION_DISPATCHED_UNVERIFIED" ? "PASS (MOCKED)" : "FAIL (MOCKED)";
}

async function runBenchmark() {
  const env = await collectEnvironmentMetadata();
  const srv = await startFixtureServer();
  const axFixture = await startUnfocusedAxWindow();
  const monitor = startContinuousDesktopMonitor();
  const baseline = await monitor.waitForBaseline();

  const metrics = {
    mcpStartupMs: [],
    browserStartMs: [],
    browserCloseMs: [],
    navigationMs: [],
    tabCreateCloseMs: [],
    cdpServerProcessingWithVerificationMs: [],
    cdpClientObservedVerifiedMs: [],
    delayedOutcomeMs: [],
    axSetValueMs: [],
    axPressMs: [],
    duplicateDispatches: 0,
    falseVerifiedSuccess: 0,
    closedSessionRejection: "FAIL",
    liveBrowserCrashDetection: "FAIL",
    mockedInFlightDisconnect: "FAIL",
    nativeAxActionStatus: "FAIL",
  };

  const prevAllowlist = process.env.MACOS_CONTROL_ALLOWLIST;
  const prevMode = process.env.MACOS_CONTROL_INPUT_MODE;
  process.env.MACOS_CONTROL_ALLOWLIST = "swift-frontend,swift,Finder,TextEdit";
  process.env.MACOS_CONTROL_INPUT_MODE = "background_strict";

  const cdpManager = new CdpManager();
  const server = createMacosControlServer({ cdpManager });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "non-interference-bench", version: "1.0.0" }, { capabilities: {} });

  let sessionId = "";
  try {
    // 1. MCP startup (n=1)
    const tStartMcp = performance.now();
    await Promise.all([server.connect(st), client.connect(ct)]);
    await client.listTools();
    metrics.mcpStartupMs.push(performance.now() - tStartMcp);

    // 2. Browser session start (n=1)
    const tBrowserStart = performance.now();
    const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
    metrics.browserStartMs.push(performance.now() - tBrowserStart);
    sessionId = JSON.parse(startRes.content[0].text).sessionId;

    // 3. Browser navigation (n=5)
    for (let i = 0; i < 5; i++) {
      const tNav = performance.now();
      await client.callTool({
        name: "cdp_navigate",
        arguments: {
          sessionId,
          url: `${srv.url}?i=${i}`,
          expectedOutcome: { mode: "final_state", condition: { type: "url_matches", pattern: `i=${i}` } },
        },
      });
      metrics.navigationMs.push(performance.now() - tNav);
    }

    // 4. Tab creation & close (n=3)
    for (let i = 0; i < 3; i++) {
      const tTab = performance.now();
      const tabRes = await client.callTool({
        name: "cdp_session",
        arguments: { action: "new_tab", sessionId, url: "about:blank" },
      });
      const tabId = JSON.parse(tabRes.content[0].text).tabId;
      await client.callTool({ name: "cdp_session", arguments: { action: "close_tab", sessionId, tabId } });
      metrics.tabCreateCloseMs.push(performance.now() - tTab);
    }

    // 5. CDP actions: 3 warm-up + 30 measured samples
    const WARMUP = 3;
    const MEASURED = 30;
    for (let i = 1; i <= WARMUP + MEASURED; i++) {
      const tAct = performance.now();
      const actRes = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "#btn",
          expectedOutcome: { mode: "state_transition", condition: { type: "text_equals", selector: "#clicks", text: String(i) } },
        },
      });
      const elapsed = performance.now() - tAct;
      const receipt = JSON.parse(actRes.content[0].text);
      if (!receipt.verified) throw new Error(`CDP click ${i} did not verify`);
      if (i > WARMUP) {
        metrics.cdpServerProcessingWithVerificationMs.push(receipt.durationMs);
        metrics.cdpClientObservedVerifiedMs.push(elapsed);
      }
    }

    // 6. Delayed Expected Outcome (n=5) with fixture reset and state_transition assertion
    for (let i = 0; i < 5; i++) {
      await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "#reset-async-btn",
          expectedOutcome: { mode: "final_state", condition: { type: "element_hidden", selector: "#async-panel" } },
        },
      });

      const tAsync = performance.now();
      const asyncRes = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "#async-btn",
          expectedOutcome: {
            mode: "state_transition",
            timeoutMs: 1500,
            pollIntervalMs: 30,
            condition: { type: "element_visible", selector: "#async-panel" },
          },
        },
      });
      const elapsed = performance.now() - tAsync;
      const d = JSON.parse(asyncRes.content[0].text);
      if (d.verificationStatus !== "passed") throw new Error("Delayed expected outcome failed");
      if (d.evidence.expectedOutcome.preSatisfied !== false) {
        throw new Error("Delayed expected outcome preSatisfied must be false");
      }
      if (elapsed < 120) {
        throw new Error(`Delayed outcome passed too early (${elapsed}ms < 120ms fixture delay)`);
      }
      metrics.delayedOutcomeMs.push(elapsed);
    }

    // 7. Failed Expected Outcome + unrelated DOM mutation (#clock ticking)
    const failRes = await client.callTool({
      name: "cdp_action",
      arguments: {
        sessionId,
        action: "click",
        selector: "#noop-btn",
        expectedOutcome: { mode: "final_state", timeoutMs: 200, condition: { type: "text_equals", selector: "#status", text: "NEVER" } },
      },
    });
    const failData = JSON.parse(failRes.content[0].text);
    if (failData.verified || failData.resultCode === "VERIFIED_SUCCESS") metrics.falseVerifiedSuccess += 1;

    // 8. Already-satisfied state_transition (#status is already IDLE)
    const alreadyRes = await client.callTool({
      name: "cdp_action",
      arguments: {
        sessionId,
        action: "click",
        selector: "#noop-btn",
        expectedOutcome: { mode: "state_transition", condition: { type: "text_equals", selector: "#status", text: "IDLE" } },
      },
    });
    const alreadyData = JSON.parse(alreadyRes.content[0].text);
    if (alreadyData.verified || alreadyData.resultCode === "VERIFIED_SUCCESS") metrics.falseVerifiedSuccess += 1;

    // 9. Native AX actions (set_value + press on unfocused .accessory NSWindow, n=5)
    let axOk = true;
    for (let i = 0; i < 5; i++) {
      const obsRes = await client.callTool({
        name: "observe_window",
        arguments: { windowId: axFixture.winId, maxDepth: 5, maxNodes: 50 },
      });
      const obsData = JSON.parse(obsRes.content[0].text);
      const tf = obsData.elements.find((e) => e.role === "AXTextField");
      const btn = obsData.elements.find((e) => e.role === "AXButton" && e.label === "RunBg");
      if (!tf || !btn) {
        axOk = false;
        break;
      }
      const tSet = performance.now();
      const setRes = await client.callTool({
        name: "ax_action",
        arguments: { snapshotId: obsData.snapshotId, elementId: tf.elementId, action: "set_value", text: `Bench_${i}` },
      });
      metrics.axSetValueMs.push(performance.now() - tSet);
      const setData = JSON.parse(setRes.content[0].text);
      if (setData.verificationStatus !== "passed") axOk = false;

      const tPress = performance.now();
      const pressRes = await client.callTool({
        name: "ax_action",
        arguments: { snapshotId: obsData.snapshotId, elementId: btn.elementId, action: "press" },
      });
      metrics.axPressMs.push(performance.now() - tPress);
      const pressData = JSON.parse(pressRes.content[0].text);
      if (pressData.executionStatus !== "dispatched") axOk = false;
    }
    metrics.nativeAxActionStatus = axOk ? "PASS" : "FAIL";

    // 10. Closed-session rejection (live)
    const tClose = performance.now();
    await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } });
    metrics.browserCloseMs.push(performance.now() - tClose);
    const closedSessionId = sessionId;
    sessionId = "";

    const postCloseAct = await client.callTool({
      name: "cdp_action",
      arguments: { sessionId: closedSessionId, action: "click", selector: "#btn" },
    });
    const postCloseReceipt = JSON.parse(postCloseAct.content[0].text);
    metrics.closedSessionRejection =
      Boolean(postCloseAct.isError) && postCloseReceipt.executionStatus === "blocked" && postCloseReceipt.safeToRetry === false
        ? "PASS (LIVE)"
        : "FAIL (LIVE)";

    // 11. Live browser crash detection (start session, SIGKILL process, attempt cdp_action)
    const crashStart = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
    const crashSessionId = JSON.parse(crashStart.content[0].text).sessionId;
    const managed = cdpManager.sessions?.get(crashSessionId);
    if (managed?.process) {
      managed.process.kill("SIGKILL");
      await new Promise((r) => setTimeout(r, 150));
      const crashAct = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId: crashSessionId, action: "click", selector: "#btn" },
      });
      const crashReceipt = JSON.parse(crashAct.content[0].text);
      metrics.liveBrowserCrashDetection =
        Boolean(crashAct.isError) &&
        crashReceipt.executionStatus === "unknown" &&
        crashReceipt.verificationStatus === "inconclusive" &&
        crashReceipt.safeToRetry === false
          ? "PASS (LIVE)"
          : "FAIL (LIVE)";
    } else {
      metrics.liveBrowserCrashDetection = "INCONCLUSIVE";
    }
    await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId: crashSessionId } }).catch(() => {});

    // 12. Mocked in-flight verification disconnect
    metrics.mockedInFlightDisconnect = await runMockedDisconnectCheck();
  } finally {
    if (sessionId) {
      await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
    }
    if (prevAllowlist === undefined) delete process.env.MACOS_CONTROL_ALLOWLIST;
    else process.env.MACOS_CONTROL_ALLOWLIST = prevAllowlist;
    if (prevMode === undefined) delete process.env.MACOS_CONTROL_INPUT_MODE;
    else process.env.MACOS_CONTROL_INPUT_MODE = prevMode;
    axFixture.close();
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await srv.close();
  }

  const samples = monitor.stop();
  let maxCursorDeltaPx = 0;
  let focusChanges = 0;
  let clipboardChanges = 0;
  const unexpectedBundles = new Set();

  for (const s of samples) {
    const d = Math.hypot(s.mouseX - baseline.mouseX, s.mouseY - baseline.mouseY);
    if (d > maxCursorDeltaPx) maxCursorDeltaPx = d;
    if (s.pid !== baseline.pid) {
      focusChanges += 1;
      unexpectedBundles.add(s.bundleId);
    }
    if (s.clipCount !== baseline.clipCount) {
      clipboardChanges += 1;
    }
  }

  const report = {
    environment: env,
    continuousSampling: {
      sampleCount: samples.length,
      intervalMs: 20,
      maxCursorDeltaPx: Math.round(maxCursorDeltaPx * 100) / 100,
      cursorInterference: maxCursorDeltaPx <= 1 ? "ZERO_OBSERVED_AT_SAMPLED_POINTS" : "OBSERVED_DELTA",
      focusExcursions: focusChanges,
      unexpectedApps: [...unexpectedBundles],
      focusInterference: focusChanges === 0 ? "ZERO_OBSERVED_AT_SAMPLED_POINTS" : "OBSERVED_EXCURSION",
      clipboardChangeEvents: clipboardChanges,
      clipboardWrites: clipboardChanges === 0 ? "ZERO_OBSERVED_AT_SAMPLED_POINTS" : "OBSERVED_CHANGE",
      keyboardLeakage: "NOT_MEASURED (no global HID keystroke hook in automated idle run)",
      samplingBlindSpot: "Events shorter than 20ms occurring strictly between consecutive samples are not observable.",
    },
    latencies: {
      dispatchOnlyLatency: "NOT_MEASURED (receipt.durationMs includes verification)",
      mcpStartup: summarizeLatencies(metrics.mcpStartupMs, "single measurement (n=1)"),
      browserStart: summarizeLatencies(metrics.browserStartMs, "single measurement (n=1)"),
      browserClose: summarizeLatencies(metrics.browserCloseMs, "single measurement (n=1)"),
      navigation: summarizeLatencies(metrics.navigationMs, "small sample (n=5)"),
      tabCreateClose: summarizeLatencies(metrics.tabCreateCloseMs, "small sample (n=3)"),
      cdpServerProcessingWithVerification: summarizeLatencies(metrics.cdpServerProcessingWithVerificationMs, "30 measured after 3 warm-up"),
      cdpClientObservedVerifiedE2E: summarizeLatencies(metrics.cdpClientObservedVerifiedMs, "30 measured after 3 warm-up"),
      delayedExpectedOutcome120ms: summarizeLatencies(metrics.delayedOutcomeMs, "small sample (n=5), reset between samples, state_transition"),
      nativeAxSetValue: summarizeLatencies(metrics.axSetValueMs, "small sample (n=5)"),
      nativeAxPress: summarizeLatencies(metrics.axPressMs, "small sample (n=5)"),
    },
    reliability: {
      duplicateDispatches: metrics.duplicateDispatches,
      falseVerifiedSuccess: metrics.falseVerifiedSuccess,
      nativeAxActionStatus: metrics.nativeAxActionStatus,
      closedSessionRejection: metrics.closedSessionRejection,
      liveBrowserCrashDetection: metrics.liveBrowserCrashDetection,
      mockedInFlightDisconnect: metrics.mockedInFlightDisconnect,
    },
    concurrentHumanBenchmark: "NOT_RUN (use 'npm run benchmark:concurrent-manual' when explicitly authorized)",
  };

  console.log(JSON.stringify(report, null, 2));
}

runBenchmark().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
