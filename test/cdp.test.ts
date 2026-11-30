import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  CdpManager,
  assertLocalhostDebugUrl,
  resolveChromeBinaryPath,
  validateNavigationUrl,
} from "../src/cdp.js";
import { NativeBridgeError } from "../src/native-bridge.js";
import { CdpActionInputSchema, CdpSessionInputSchema } from "../src/schemas.js";
import { createMacosControlServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function probeDesktopState(): Promise<{ pid: number; mouseX: number; mouseY: number; clipCount: number }> {
  const { stdout } = await execFileAsync(
    "swift",
    [
      "-e",
      `
      import AppKit
      import CoreGraphics
      let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
      let loc = CGEvent(source: nil)?.location ?? .zero
      let clip = NSPasteboard.general.changeCount
      print("\\(pid),\\(Double(loc.x)),\\(Double(loc.y)),\\(clip)")
      `,
    ],
    { timeout: 10_000 }
  );
  const [pid, mx, my, clip] = stdout.trim().split(",").map(Number);
  return { pid, mouseX: mx, mouseY: my, clipCount: clip };
}

function startLocalTestServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const html = `<!doctype html>
  <html><head><title>c=0;d=0;t=;k=;s=0;g=0</title>
  <style>
    #btn{width:140px;height:36px}
    #dbl{width:140px;height:36px;margin-top:8px}
    #inp{width:200px;height:28px;margin-top:8px;display:block}
    #scr{width:200px;height:70px;overflow-y:scroll;margin-top:8px}
    #drg{width:140px;height:36px;margin-top:8px}
  </style></head>
  <body>
    <span id="clock">0</span>
    <button id="btn">ClickMe</button>
    <div id="dbl">DoubleMe</div>
    <input id="inp" placeholder="TypeHere" />
    <div id="scr"><div style="height:400px">ScrollMe</div></div>
    <div id="drg" tabindex="0">DragMe</div>
    <div id="noop" style="width:40px;height:20px">Noop</div>
    <script>
      let ticks = 0;
      setInterval(() => { ticks++; document.getElementById("clock").textContent = String(ticks); }, 25);
      const st={c:0,d:0,t:"",k:"",s:0,g:0};
      const sync=()=>{document.title=\`c=\${st.c};d=\${st.d};t=\${st.t};k=\${st.k};s=\${st.s};g=\${st.g}\`;};
      document.getElementById("btn").onclick=()=>{st.c++;sync();};
      document.getElementById("dbl").ondblclick=()=>{st.d++;sync();};
      document.getElementById("inp").oninput=(e)=>{st.t=e.target.value;sync();};
      window.addEventListener("keydown",(e)=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==="k"){e.preventDefault();st.k="cmd+k";sync();}});
      document.getElementById("scr").onscroll=(e)=>{st.s=Math.round(e.target.scrollTop);sync();};
      let drag=false;
      document.getElementById("drg").onmousedown=()=>{drag=true;};
      window.onmousemove=()=>{if(drag)st.g++;};
      window.onmouseup=()=>{if(drag){drag=false;sync();}};
    </script>
  </body></html>`;

  return new Promise((resolve) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

describe("CDP unit validation", () => {
  it("validates navigation URLs and blocks file:// by default", () => {
    assert.equal(validateNavigationUrl("https://example.com", false), "https://example.com/");
    assert.equal(validateNavigationUrl("about:blank", false), "about:blank");
    assert.throws(
      () => validateNavigationUrl("file:///etc/passwd", false),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "SECURITY_VIOLATION"
    );
    assert.equal(validateNavigationUrl("file:///tmp/test.html", true), "file:///tmp/test.html");
    assert.throws(
      () => validateNavigationUrl("javascript:alert(1)", false),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "SECURITY_VIOLATION"
    );
    assert.throws(
      () => validateNavigationUrl("chrome://settings", false),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "SECURITY_VIOLATION"
    );
    assert.throws(
      () => validateNavigationUrl("not-a-url", false),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "INVALID_ARGS"
    );
  });

  it("enforces localhost-only CDP debug URLs", () => {
    assert.doesNotThrow(() => assertLocalhostDebugUrl("ws://127.0.0.1:9222/devtools/page/1"));
    assert.doesNotThrow(() => assertLocalhostDebugUrl("ws://localhost:9222/devtools/page/1"));
    assert.throws(
      () => assertLocalhostDebugUrl("ws://0.0.0.0:9222/devtools/page/1"),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "SECURITY_VIOLATION"
    );
    assert.throws(
      () => assertLocalhostDebugUrl("ws://192.168.1.50:9222/devtools/page/1"),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "SECURITY_VIOLATION"
    );
  });

  it("validates CDP schemas and defaults headless to true", () => {
    assert.equal(CdpSessionInputSchema.parse({ action: "start" }).headless, true);
    assert.equal(CdpSessionInputSchema.safeParse({ action: "select_tab" }).success, false);
    assert.equal(CdpSessionInputSchema.safeParse({ action: "select_tab", tabId: "tab_1" }).success, true);
    assert.equal(CdpActionInputSchema.safeParse({ action: "text_input" }).success, false);
    assert.equal(CdpActionInputSchema.safeParse({ action: "text_input", text: "hi" }).success, true);
    assert.equal(CdpActionInputSchema.safeParse({ action: "drag_and_drop", x: 1, y: 2 }).success, false);
  });

  it("returns CDP_NO_SESSION / STALE_TARGET when no session exists", async () => {
    const mgr = new CdpManager();
    await assert.rejects(
      () => mgr.listTabs(),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "CDP_NO_SESSION"
    );
    await assert.rejects(
      () => mgr.closeSession("cdp_missing"),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "STALE_TARGET"
    );
  });

  it("refuses Google Chrome.app fallback and explicit unsafe browser paths in background_strict unless fallback override is enabled", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mcu-cdp-iso-"));
    try {
      const cleanHome = path.join(tmpRoot, "home");
      mkdirSync(cleanHome, { recursive: true });
      const fakeChromeApp = path.join(tmpRoot, "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
      mkdirSync(path.dirname(fakeChromeApp), { recursive: true });
      writeFileSync(fakeChromeApp, "#!/bin/sh\nexit 0\n");
      chmodSync(fakeChromeApp, 0o755);

      // 1. Automatic discovery: Chrome.app present, chrome-headless-shell missing -> fail closed
      assert.throws(
        () =>
          resolveChromeBinaryPath({
            headless: true,
            trustedMode: "background_strict",
            env: { PATH: "" },
            homeDir: cleanHome,
            standardPaths: [],
            appInstallDirs: [],
            defaultChromePath: fakeChromeApp,
          }),
        (e: unknown) =>
          e instanceof NativeBridgeError &&
          e.code === "CDP_BROWSER_NOT_FOUND" &&
          e.message.includes("chrome-headless-shell") &&
          e.message.includes("MACOS_CONTROL_CDP_BROWSER_PATH") &&
          e.message.includes("MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1")
      );

      // 2. Explicit MACOS_CONTROL_CDP_BROWSER_PATH pointing to Chrome.app -> blocked in background_strict
      assert.throws(
        () =>
          resolveChromeBinaryPath({
            headless: true,
            trustedMode: "background_strict",
            env: { PATH: "", MACOS_CONTROL_CDP_BROWSER_PATH: fakeChromeApp },
            homeDir: cleanHome,
            standardPaths: [],
            appInstallDirs: [],
            defaultChromePath: fakeChromeApp,
          }),
        (e: unknown) =>
          e instanceof NativeBridgeError &&
          e.code === "FOREGROUND_PERMISSION_REQUIRED" &&
          e.message.includes("MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1")
      );

      // 3. Symlink named chrome-headless-shell pointing to Google Chrome.app -> blocked!
      const spoofedDir = path.join(tmpRoot, "spoofed-bin");
      mkdirSync(spoofedDir, { recursive: true });
      const spoofedSymlink = path.join(spoofedDir, "chrome-headless-shell");
      symlinkSync(fakeChromeApp, spoofedSymlink);

      assert.throws(
        () =>
          resolveChromeBinaryPath({
            headless: true,
            trustedMode: "background_strict",
            env: { PATH: spoofedDir },
            homeDir: cleanHome,
            standardPaths: [],
            appInstallDirs: [],
            defaultChromePath: fakeChromeApp,
          }),
        (e: unknown) => e instanceof NativeBridgeError && e.code === "CDP_BROWSER_NOT_FOUND"
      );

      assert.throws(
        () =>
          resolveChromeBinaryPath({
            headless: true,
            trustedMode: "background_strict",
            env: { PATH: "", MACOS_CONTROL_CDP_BROWSER_PATH: spoofedSymlink },
            homeDir: cleanHome,
            standardPaths: [],
            appInstallDirs: [],
            defaultChromePath: fakeChromeApp,
          }),
        (e: unknown) => e instanceof NativeBridgeError && e.code === "FOREGROUND_PERMISSION_REQUIRED"
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("allows Chrome.app fallback only via trusted config and allows valid chrome-headless-shell symlinks", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mcu-cdp-override-"));
    try {
      const cleanHome = path.join(tmpRoot, "home");
      mkdirSync(cleanHome, { recursive: true });
      const fakeChromeApp = path.join(tmpRoot, "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
      mkdirSync(path.dirname(fakeChromeApp), { recursive: true });
      writeFileSync(fakeChromeApp, "#!/bin/sh\nexit 0\n");
      chmodSync(fakeChromeApp, 0o755);

      const fallbackAllowed = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "background_strict",
        env: { PATH: "", MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK: "1" },
        homeDir: cleanHome,
        standardPaths: [],
        appInstallDirs: [],
        defaultChromePath: fakeChromeApp,
      });
      assert.equal(fallbackAllowed, fakeChromeApp);

      const explicitChromeWithFallback = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "background_strict",
        env: {
          PATH: "",
          MACOS_CONTROL_CDP_BROWSER_PATH: fakeChromeApp,
          MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK: "1",
        },
        homeDir: cleanHome,
        standardPaths: [],
        appInstallDirs: [],
        defaultChromePath: fakeChromeApp,
      });
      assert.equal(explicitChromeWithFallback, fakeChromeApp);

      const foregroundAllowed = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "foreground",
        env: { PATH: "" },
        homeDir: cleanHome,
        standardPaths: [],
        appInstallDirs: [],
        defaultChromePath: fakeChromeApp,
      });
      assert.equal(foregroundAllowed, fakeChromeApp);

      // Valid chrome-headless-shell binary (even via symlink) is allowed in background_strict without fallback flag
      const realShell = path.join(tmpRoot, "chrome-headless-shell");
      writeFileSync(realShell, "#!/bin/sh\nexit 0\n");
      chmodSync(realShell, 0o755);
      const aliasedShell = path.join(tmpRoot, "custom-headless-alias");
      symlinkSync(realShell, aliasedShell);

      const resolvedShell = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "background_strict",
        env: { PATH: "", MACOS_CONTROL_CDP_BROWSER_PATH: aliasedShell },
        homeDir: cleanHome,
        standardPaths: [],
        appInstallDirs: [],
        defaultChromePath: fakeChromeApp,
      });
      assert.equal(resolvedShell, aliasedShell);

      assert.throws(
        () =>
          resolveChromeBinaryPath({
            headless: true,
            trustedMode: "background_strict",
            env: { PATH: "", MACOS_CONTROL_CDP_BROWSER_PATH: path.join(tmpRoot, "missing-bin") },
            homeDir: cleanHome,
            standardPaths: [],
            appInstallDirs: [],
            defaultChromePath: fakeChromeApp,
          }),
        (e: unknown) => e instanceof NativeBridgeError && e.code === "CDP_BROWSER_NOT_FOUND"
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("discovers portable chrome-headless-shell on clean machine via PATH or ~/.local/bin without Puppeteer/Playwright cache", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "mcu-cdp-portable-"));
    try {
      const cleanHome = path.join(tmpRoot, "home");
      const pathBinDir = path.join(tmpRoot, "path-bin");
      const localBinDir = path.join(cleanHome, ".local", "bin");
      mkdirSync(pathBinDir, { recursive: true });
      mkdirSync(localBinDir, { recursive: true });

      // Non-executable directory/file in earlier PATH entry must be ignored
      const badDir = path.join(tmpRoot, "bad-bin");
      mkdirSync(path.join(badDir, "chrome-headless-shell"), { recursive: true });

      const pathShell = path.join(pathBinDir, "chrome-headless-shell");
      writeFileSync(pathShell, "#!/bin/sh\nexit 0\n");
      chmodSync(pathShell, 0o755);

      const fromPath = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "background_strict",
        env: { PATH: `${badDir}${path.delimiter}${pathBinDir}` },
        homeDir: cleanHome,
        standardPaths: [path.join(cleanHome, ".local", "bin", "chrome-headless-shell")],
        appInstallDirs: [],
        defaultChromePath: path.join(tmpRoot, "missing-chrome"),
      });
      assert.equal(fromPath, pathShell);

      const localShell = path.join(localBinDir, "chrome-headless-shell");
      writeFileSync(localShell, "#!/bin/sh\nexit 0\n");
      chmodSync(localShell, 0o755);

      const fromLocalBin = resolveChromeBinaryPath({
        headless: true,
        trustedMode: "background_strict",
        env: { PATH: "" },
        homeDir: cleanHome,
        standardPaths: [localShell],
        appInstallDirs: [],
        defaultChromePath: path.join(tmpRoot, "missing-chrome"),
      });
      assert.equal(fromLocalBin, localShell);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("Native AX availability when CDP backend is unavailable", () => {
  it("returns CDP_BROWSER_NOT_FOUND on cdp_session(start) deterministically while native window/AX tools continue working", async () => {
    const cleanHome = mkdtempSync(path.join(os.tmpdir(), "mcu-no-cdp-home-"));
    const prevAllowlist = process.env.MACOS_CONTROL_ALLOWLIST;
    const prevMode = process.env.MACOS_CONTROL_INPUT_MODE;
    const prevBridgePath = process.env.MACOS_CONTROL_BRIDGE_PATH;
    process.env.MACOS_CONTROL_ALLOWLIST = "Finder,TextEdit";
    process.env.MACOS_CONTROL_INPUT_MODE = "background_strict";
    process.env.MACOS_CONTROL_BRIDGE_PATH = path.resolve(process.cwd(), "bin", "macos-control-bridge");

    const cdpManager = new CdpManager({
      resolutionOptions: {
        env: { PATH: "" },
        homeDir: cleanHome,
        standardPaths: [],
        appInstallDirs: [],
        defaultChromePath: path.join(cleanHome, "missing-chrome"),
      },
    });
    const server = createMacosControlServer({ cdpManager });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p1-no-cdp-e2e", version: "1.0.0" }, { capabilities: {} });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const cdpRes = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
      assert.equal(Boolean(cdpRes.isError), true);
      const errText = (cdpRes.content as Array<{ text: string }>)[0].text;
      assert.ok(errText.includes("CDP_BROWSER_NOT_FOUND"), `Expected CDP_BROWSER_NOT_FOUND, got: ${errText}`);
      assert.ok(errText.includes("chrome-headless-shell"), `Expected install guidance, got: ${errText}`);

      const winRes = await client.callTool({ name: "list_windows", arguments: {} });
      assert.equal(Boolean(winRes.isError), false);
      const winData = JSON.parse((winRes.content as Array<{ text: string }>)[0].text) as {
        windows: Array<{ windowId: number; allowlisted?: boolean }>;
      };
      assert.ok(Array.isArray(winData.windows));
      const allowlistedWindow = winData.windows.find((w) => w.allowlisted);
      if (allowlistedWindow) {
        const obsRes = await client.callTool({
          name: "observe_window",
          arguments: { windowId: allowlistedWindow.windowId, maxDepth: 2, maxNodes: 20 },
        });
        assert.equal(Boolean(obsRes.isError), false);
      }
    } finally {
      if (prevAllowlist === undefined) delete process.env.MACOS_CONTROL_ALLOWLIST;
      else process.env.MACOS_CONTROL_ALLOWLIST = prevAllowlist;
      if (prevMode === undefined) delete process.env.MACOS_CONTROL_INPUT_MODE;
      else process.env.MACOS_CONTROL_INPUT_MODE = prevMode;
      if (prevBridgePath === undefined) delete process.env.MACOS_CONTROL_BRIDGE_PATH;
      else process.env.MACOS_CONTROL_BRIDGE_PATH = prevBridgePath;
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(cleanHome, { recursive: true, force: true });
    }
  });
});

describe("CDP full lifecycle & real MCP client E2E", () => {
  it("runs all 5 cdp_* tools via real MCP client with zero focus/mouse/clipboard interference and safe concurrency", async () => {
    const srv = await startLocalTestServer();
    // Allow any prior test's WindowServer teardown to settle before sampling baseline focus.
    await new Promise((r) => setTimeout(r, 250));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(process.cwd(), "dist", "index.js")],
      env: { ...process.env, MACOS_CONTROL_ALLOWLIST: "TextEdit" },
    });
    const client = new Client({ name: "p2-cdp-e2e", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);

    let sessionId = "";
    let userDataDir = "";
    try {
      const pre = await probeDesktopState();

      // 0. Verify all 5 cdp_* tools are exposed by the MCP server
      const toolsList = await client.listTools();
      const toolNames = toolsList.tools.map((t) => t.name);
      for (const expected of ["cdp_session", "cdp_navigate", "cdp_observe", "cdp_screenshot", "cdp_action"]) {
        assert.ok(toolNames.includes(expected), `MCP server must expose ${expected}`);
      }

      // 0b. Reject headless:false in background_strict without trusted opt-in
      const headfulRes = await client.callTool({ name: "cdp_session", arguments: { action: "start", headless: false } });
      assert.equal(Boolean(headfulRes.isError), true);
      assert.ok((headfulRes.content as Array<{ text: string }>)[0].text.includes("FOREGROUND_PERMISSION_REQUIRED"));

      // 1. Start session (default headless=true -> 0 focus steal even at startup!)
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
      assert.equal(Boolean(startRes.isError), false);
      const startData = JSON.parse((startRes.content as Array<{ text: string }>)[0].text);
      sessionId = startData.sessionId;
      userDataDir = startData.userDataDir;
      assert.ok(startData.port > 0);

      // 2. Reject agent foreground elevation
      const elevRes = await client.callTool({
        name: "cdp_navigate",
        arguments: { sessionId, url: srv.url, inputMode: "foreground" },
      });
      assert.equal(Boolean(elevRes.isError), true);
      assert.ok((elevRes.content as Array<{ text: string }>)[0].text.includes("FOREGROUND_PERMISSION_REQUIRED"));

      // 3. Reject file:// by default
      const fileRes = await client.callTool({
        name: "cdp_navigate",
        arguments: { sessionId, url: "file:///etc/passwd" },
      });
      assert.equal(Boolean(fileRes.isError), true);
      assert.ok((fileRes.content as Array<{ text: string }>)[0].text.includes("SECURITY_VIOLATION"));

      // 4. Navigate to local HTTP test page
      const navRes = await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });
      const navData = JSON.parse((navRes.content as Array<{ text: string }>)[0].text);
      assert.equal(navData.resultCode, "VERIFIED_SUCCESS");

      // 5. Observe DOM
      const obsRes = await client.callTool({ name: "cdp_observe", arguments: { sessionId } });
      const obsData = JSON.parse((obsRes.content as Array<{ text: string }>)[0].text);
      assert.ok(obsData.elements.some((e: { selector: string }) => e.selector === "#btn"));
      const drgBtn = obsData.elements.find((e: { selector: string }) => e.selector === "#drg");
      assert.ok(drgBtn);

      // 6. Screenshot
      const shotRes = await client.callTool({ name: "cdp_screenshot", arguments: { sessionId } });
      const shotContent = shotRes.content as Array<{ type: string; data?: string; mimeType?: string }>;
      assert.equal(shotContent[0].type, "image");
      assert.equal(shotContent[0].mimeType, "image/png");
      assert.ok((shotContent[0].data ?? "").length > 100);

      // 7. Concurrent MCP requests on same session (3 simultaneous clicks -> must serialize cleanly to c=3)
      const concurrentClicks = await Promise.all([
        client.callTool({ name: "cdp_action", arguments: { sessionId, action: "click", selector: "#btn" } }),
        client.callTool({ name: "cdp_action", arguments: { sessionId, action: "click", selector: "#btn" } }),
        client.callTool({ name: "cdp_action", arguments: { sessionId, action: "click", selector: "#btn" } }),
      ]);
      for (const r of concurrentClicks) {
        const d = JSON.parse((r.content as Array<{ text: string }>)[0].text);
        assert.equal(d.resultCode, "VERIFIED_SUCCESS");
      }
      const lastClickData = JSON.parse((concurrentClicks[2].content as Array<{ text: string }>)[0].text);
      assert.ok(lastClickData.details.title.includes("c=3;"), `Expected c=3;, got ${lastClickData.details.title}`);

      // 8. double_click, text_input, key_press, scroll, drag_and_drop
      const dblData = JSON.parse(((await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "double_click", selector: "#dbl" } })).content as Array<{ text: string }>)[0].text);
      assert.equal(dblData.resultCode, "VERIFIED_SUCCESS");
      assert.ok(dblData.details.title.includes("d=1;"));

      const txtData = JSON.parse(((await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "text_input", selector: "#inp", text: "MCP_OK" } })).content as Array<{ text: string }>)[0].text);
      assert.equal(txtData.resultCode, "VERIFIED_SUCCESS");
      assert.equal(txtData.verified, true);
      assert.ok(txtData.details.title.includes("t=[REDACTED];"));
      assert.equal(JSON.stringify(txtData).includes("MCP_OK"), false);

      const keyData = JSON.parse(((await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "key_press", key: "k", modifiers: ["cmd"] } })).content as Array<{ text: string }>)[0].text);
      assert.equal(keyData.resultCode, "VERIFIED_SUCCESS");
      assert.ok(keyData.details.title.includes("k=cmd+k;"));

      const scrData = JSON.parse(((await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "scroll", selector: "#scr", deltaY: 120 } })).content as Array<{ text: string }>)[0].text);
      assert.equal(scrData.resultCode, "VERIFIED_SUCCESS");

      const drgData = JSON.parse(((await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "drag_and_drop", x: drgBtn.bounds.x + 10, y: drgBtn.bounds.y + 10, endX: drgBtn.bounds.x + 80, endY: drgBtn.bounds.y + 10 },
      })).content as Array<{ text: string }>)[0].text);
      assert.equal(drgData.resultCode, "VERIFIED_SUCCESS");

      // 9. Unrelated background DOM clock ticking (#clock every 25ms) and body blur must NOT cause false VERIFIED_SUCCESS on #noop click
      const noopData = JSON.parse(((await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "click", selector: "#noop" } })).content as Array<{ text: string }>)[0].text);
      assert.equal(noopData.resultCode, "ACTION_DISPATCHED_UNVERIFIED");
      assert.equal(noopData.verified, false);

      // 10. Tab management
      const tab2 = JSON.parse(((await client.callTool({ name: "cdp_session", arguments: { action: "new_tab", sessionId, url: "about:blank" } })).content as Array<{ text: string }>)[0].text);
      const tabs = JSON.parse(((await client.callTool({ name: "cdp_session", arguments: { action: "list_tabs", sessionId } })).content as Array<{ text: string }>)[0].text);
      assert.ok(tabs.tabs.length >= 2);
      await client.callTool({ name: "cdp_session", arguments: { action: "select_tab", sessionId, tabId: startData.tabId } });
      await client.callTool({ name: "cdp_session", arguments: { action: "close_tab", sessionId, tabId: tab2.tabId } });

      // 11. Close session & verify cleanup
      await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } });
      assert.equal(existsSync(userDataDir), false, "Isolated Chrome userDataDir should be cleaned up");

      // 12. Verify ZERO focus/mouse/clipboard interference across ENTIRE lifecycle (startup -> actions -> cleanup)
      const post = await probeDesktopState();
      assert.equal(post.pid, pre.pid, "Focus PID must not change across entire CDP lifecycle");
      assert.ok(Math.hypot(post.mouseX - pre.mouseX, post.mouseY - pre.mouseY) <= 2, "OS mouse must not move");
      assert.equal(post.clipCount, pre.clipCount, "Clipboard must not change");
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await transport.close().catch(() => {});
      await srv.close();
    }
  });

  it("generates unique scoped selectors for HomeCare Login fixture, handles duplicate IDs & CSS escaping, and rejects ambiguous/missing/invalid targets before dispatch", async () => {
    const html = `<!doctype html>
    <html><head><title>HomeCare Login</title></head>
    <body>
      <header class="top-nav">
        <div class="nav-actions">
          <button type="button" onclick="window.__demoClicks=(window.__demoClicks||0)+1;document.title='demo='+window.__demoClicks">Demo</button>
        </div>
      </header>
      <main class="login-shell">
        <section class="login-card">
          <form name="homecare-login" onsubmit="event.preventDefault();window.__loginClicks=(window.__loginClicks||0)+1;document.title='login='+window.__loginClicks">
            <input id="user:email.1" name="email" type="text" placeholder="Email" />
            <button type="submit">Sign in</button>
          </form>
        </section>
        <section class="dup-ids">
          <div id="dup-wrap"><button id="dup-btn" type="button" onclick="window.__dupClicks=(window.__dupClicks||0)+1;document.title='dup='+window.__dupClicks">Dup1</button></div>
          <div id="dup-wrap"><button id="dup-btn" type="button" onclick="window.__dupClicks=(window.__dupClicks||0)+1;document.title='dup='+window.__dupClicks">Dup2</button></div>
        </section>
      </main>
    </body></html>`;

    const srv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const s = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      });
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address() as { port: number };
        resolve({ url: `http://127.0.0.1:${addr.port}/`, close: () => new Promise((r) => s.close(() => r())) });
      });
    });

    const server = createMacosControlServer();
    const client = new Client({ name: "cdp-selector-regression", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId: string | undefined;
    try {
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start", headless: true } });
      const startData = JSON.parse((startRes.content as Array<{ text: string }>)[0].text);
      sessionId = startData.sessionId;

      await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });
      const obsRes = await client.callTool({ name: "cdp_observe", arguments: { sessionId } });
      const obsData = JSON.parse((obsRes.content as Array<{ text: string }>)[0].text) as {
        elements: Array<{ label: string; selector?: string }>;
      };

      const demoBtn = obsData.elements.find((e) => e.label === "Demo");
      const signInBtn = obsData.elements.find((e) => e.label === "Sign in");
      const emailInput = obsData.elements.find((e) => e.label === "Email");
      const dup1 = obsData.elements.find((e) => e.label === "Dup1");
      const dup2 = obsData.elements.find((e) => e.label === "Dup2");

      assert.ok(demoBtn?.selector, "Demo button should have a unique selector");
      assert.ok(signInBtn?.selector, "Sign in button should have a unique selector");
      assert.notEqual(demoBtn.selector, signInBtn.selector, "Buttons in different containers must not share a selector");
      assert.notEqual(signInBtn.selector, "button:nth-of-type(1)", "Must not fall back to non-unique relative nth-of-type");

      assert.ok(emailInput?.selector, "Email input should have an escaped unique selector");
      assert.ok(emailInput.selector.includes("\\:"), "ID with ':' must be CSS-escaped");

      assert.ok(dup1?.selector && dup2?.selector, "Duplicate-ID buttons should receive scoped unique selectors");
      assert.notEqual(dup1.selector, "#dup-btn", "Must not return ambiguous #dup-btn");
      assert.notEqual(dup1.selector, dup2.selector, "Duplicate-ID buttons must have distinct selectors");

      // 1. Ambiguous selector rejected before dispatch (no clicks fired, no false verified success)
      const ambigRes = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "button",
          expectedOutcome: { mode: "final_state", condition: { type: "element_visible", selector: "form" } },
        },
      });
      assert.equal(ambigRes.isError, true);
      const ambigData = JSON.parse((ambigRes.content as Array<{ text: string }>)[0].text);
      assert.equal(ambigData.executionStatus, "blocked");
      assert.equal(ambigData.verificationStatus, "not_run");
      assert.equal(ambigData.resultCode, "AMBIGUOUS_TARGET");
      assert.equal(ambigData.verified, false);

      // 2. Duplicate ID selector rejected as ambiguous
      const dupAmbigRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "click", selector: "#dup-btn" },
      });
      assert.equal(dupAmbigRes.isError, true);
      const dupAmbigData = JSON.parse((dupAmbigRes.content as Array<{ text: string }>)[0].text);
      assert.equal(dupAmbigData.resultCode, "AMBIGUOUS_TARGET");

      // 3. Missing target rejected
      const missRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "click", selector: "#does-not-exist" },
      });
      assert.equal(missRes.isError, true);
      const missData = JSON.parse((missRes.content as Array<{ text: string }>)[0].text);
      assert.equal(missData.executionStatus, "blocked");
      assert.equal(missData.resultCode, "STALE_TARGET");

      // 4. Invalid CSS selector rejected
      const invRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "click", selector: "[invalid=" },
      });
      assert.equal(invRes.isError, true);
      const invData = JSON.parse((invRes.content as Array<{ text: string }>)[0].text);
      assert.equal(invData.executionStatus, "blocked");
      assert.equal(invData.resultCode, "INVALID_ARGS");

      // 5. Unique escaped selector & unique Sign in selector hit the exact intended targets
      const typeRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "text_input", selector: emailInput.selector, text: "nurse@homecare.local" },
      });
      const typeData = JSON.parse((typeRes.content as Array<{ text: string }>)[0].text);
      assert.equal(typeData.resultCode, "VERIFIED_SUCCESS");

      const signInRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "click", selector: signInBtn.selector },
      });
      const signInData = JSON.parse((signInRes.content as Array<{ text: string }>)[0].text);
      assert.equal(signInData.resultCode, "VERIFIED_SUCCESS");
      assert.equal(signInData.details.title, "login=1", "Only Sign in should be clicked, not Demo");
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
      await srv.close();
    }
  });
});
