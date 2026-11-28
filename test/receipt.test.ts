import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CdpManager } from "../src/cdp.js";
import { NativeBridgeError } from "../src/native-bridge.js";
import {
  buildActionErrorReceipt,
  buildActionReceipt,
  classifyErrorExecutionStatus,
  redactSensitiveText,
} from "../src/receipt.js";
import { createMacosControlServer } from "../src/server.js";

describe("Unified Action Receipt unit & redaction", () => {
  it("separates executionStatus and verificationStatus across success, unverified dispatch, blocked, failed, and unknown", () => {
    const startedAtMs = Date.now() - 12;

    const axVerified = buildActionReceipt({
      backend: "ax",
      action: "set_value",
      target: { windowId: 10, snapshotId: "snap_1", elementId: "el_1", role: "AXTextField", label: "Notes" },
      startedAtMs,
      executionStatus: "dispatched",
      verificationStatus: "passed",
      resultCode: "VERIFIED_SUCCESS",
      evidence: { method: "ax_set_value", valueMatched: true },
      extraSecrets: ["MyPrivateNoteSecret"],
      legacyPayload: { ok: true, status: "verified", verified: true, readBackValue: "MyPrivateNoteSecret" },
    });
    assert.ok(axVerified.actionId.startsWith("act_ax_"));
    assert.equal(axVerified.backend, "ax");
    assert.equal(axVerified.executionStatus, "dispatched");
    assert.equal(axVerified.verificationStatus, "passed");
    assert.equal(axVerified.verified, true);
    assert.equal(axVerified.resultCode, "VERIFIED_SUCCESS");
    assert.equal(axVerified.evidence.valueMatched, true);
    assert.equal(JSON.stringify(axVerified).includes("MyPrivateNoteSecret"), false);
    assert.equal(axVerified.readBackValue, "[REDACTED]");
    assert.equal(axVerified.safeToRetry, false);
    assert.ok(axVerified.durationMs >= 0);

    const mouseDispatched = buildActionReceipt({
      backend: "foreground",
      action: "click",
      target: { windowId: 10, x: 50, y: 60 },
      startedAtMs,
      executionStatus: "dispatched",
      verificationStatus: "not_run",
      resultCode: "ACTION_DISPATCHED_UNVERIFIED",
      evidence: { method: "cgevent_mouse", activeApp: "TextEdit" },
      legacyPayload: { ok: true, action: "click", x: 50, y: 60, activeApp: "TextEdit" },
    });
    assert.equal(mouseDispatched.executionStatus, "dispatched");
    assert.equal(mouseDispatched.verificationStatus, "not_run");
    assert.equal(mouseDispatched.verified, false);
    assert.equal(mouseDispatched.safeToRetry, false);

    assert.equal(classifyErrorExecutionStatus("FOREGROUND_PERMISSION_REQUIRED"), "blocked");
    assert.equal(classifyErrorExecutionStatus("STALE_SNAPSHOT"), "blocked");
    assert.equal(classifyErrorExecutionStatus("TIMEOUT"), "unknown");
    assert.equal(classifyErrorExecutionStatus("CDP_TIMEOUT"), "unknown");
    assert.equal(classifyErrorExecutionStatus("CDP_DISCONNECTED"), "unknown");
    assert.equal(classifyErrorExecutionStatus("CDP_BROWSER_CRASHED"), "unknown");
    assert.equal(classifyErrorExecutionStatus("BRIDGE_CRASHED"), "unknown");
    assert.equal(classifyErrorExecutionStatus("CDP_ERROR"), "unknown");
    assert.equal(classifyErrorExecutionStatus("INTERNAL_ERROR"), "unknown");
    assert.equal(classifyErrorExecutionStatus("CDP_ERROR", "Rejected", "pre_dispatch"), "failed");
    assert.equal(classifyErrorExecutionStatus("TIMEOUT", "Pre-dispatch lock timeout", "pre_dispatch"), "failed");
    assert.equal(classifyErrorExecutionStatus("TIMEOUT", "In-flight timeout", "in_flight"), "unknown");
    assert.equal(
      classifyErrorExecutionStatus(
        "USER_INTERFERENCE_DETECTED",
        "Target window 1 is currently focused by the user. Refusing background action."
      ),
      "blocked"
    );
    assert.equal(
      classifyErrorExecutionStatus(
        "USER_INTERFERENCE_DETECTED",
        "Foreground/focus state changed during background ax_action (pid 1->2)."
      ),
      "dispatched"
    );

    const preDispatchTimeout = buildActionErrorReceipt({
      backend: "cdp",
      action: "click",
      target: { sessionId: "cdp_1", tabId: "tab_1", selector: "#pay" },
      startedAtMs,
      phase: "pre_dispatch",
      error: new NativeBridgeError("CDP_TIMEOUT", "Timed out before dispatch"),
    });
    assert.equal(preDispatchTimeout.executionStatus, "failed");
    assert.equal(preDispatchTimeout.verificationStatus, "not_run");
    assert.equal(preDispatchTimeout.safeToRetry, false);

    const timeoutReceipt = buildActionErrorReceipt({
      backend: "cdp",
      action: "click",
      target: { sessionId: "cdp_1", tabId: "tab_1", selector: "#pay" },
      startedAtMs,
      phase: "in_flight",
      error: new NativeBridgeError("CDP_TIMEOUT", "Timed out after 15000ms"),
    });
    assert.equal(timeoutReceipt.executionStatus, "unknown");
    assert.equal(timeoutReceipt.verificationStatus, "inconclusive");
    assert.equal(timeoutReceipt.verified, false);
    assert.equal(timeoutReceipt.safeToRetry, false);
    assert.ok(timeoutReceipt.retryGuidance?.includes("do not blind-retry"));

    const postActionInterference = buildActionErrorReceipt({
      backend: "ax",
      action: "press",
      target: { windowId: 1, snapshotId: "s1", elementId: "e1" },
      startedAtMs,
      phase: "in_flight",
      error: new NativeBridgeError(
        "USER_INTERFERENCE_DETECTED",
        "Foreground/focus state changed during background ax_action (pid 10->20)."
      ),
    });
    assert.equal(postActionInterference.executionStatus, "dispatched");
    assert.equal(postActionInterference.verificationStatus, "inconclusive");
    assert.equal(postActionInterference.safeToRetry, false);

    const genericCdpError = buildActionErrorReceipt({
      backend: "cdp",
      action: "click",
      target: { sessionId: "cdp_1", tabId: "tab_1", selector: "#btn" },
      startedAtMs,
      error: new NativeBridgeError("CDP_ERROR", "Target rejected command"),
    });
    assert.equal(genericCdpError.executionStatus, "unknown");
    assert.equal(genericCdpError.verificationStatus, "inconclusive");
    assert.equal(genericCdpError.safeToRetry, false);
  });

  it("redacts sensitive values across receipt target, legacy fields, evidence, and errors", () => {
    const rawText = redactSensitiveText(
      "Bearer my-jwt-token https://alice:supersecret@example.com/cb?token=tok123&password=pw456 secret=abc"
    );
    assert.equal(rawText.includes("my-jwt-token"), false);
    assert.equal(rawText.includes("supersecret"), false);
    assert.equal(rawText.includes("tok123"), false);
    assert.equal(rawText.includes("pw456"), false);
    assert.equal(rawText.includes("=abc"), false);

    const axSecretReceipt = buildActionReceipt({
      backend: "ax",
      action: "set_value",
      target: {
        windowId: 1,
        snapshotId: "s1",
        elementId: "e1",
        role: "AXSecureTextField",
        label: "Password",
      },
      startedAtMs: Date.now(),
      executionStatus: "dispatched",
      verificationStatus: "passed",
      resultCode: "VERIFIED_SUCCESS",
      evidence: { method: "ax_set_value", valueMatched: true },
      extraSecrets: ["S3cr3tP@ss!"],
      legacyPayload: { ok: true, readBackValue: "S3cr3tP@ss!" },
    });
    assert.equal(axSecretReceipt.evidence.valueMatched, true);
    assert.equal(axSecretReceipt.readBackValue, "[REDACTED]");

    const cdpSecretError = buildActionErrorReceipt({
      backend: "cdp",
      action: "text_input",
      target: { sessionId: "cdp_1", selector: "input[type='password']", url: "https://u:p@127.0.0.1/?token=xyz" },
      startedAtMs: Date.now(),
      error: new NativeBridgeError("CDP_TIMEOUT", "Failed while typing MySecret123!"),
      extraSecrets: ["MySecret123!"],
    });
    assert.equal(JSON.stringify(cdpSecretError).includes("MySecret123!"), false);
    assert.equal(JSON.stringify(cdpSecretError).includes("xyz"), false);
    assert.equal(JSON.stringify(cdpSecretError).includes(":p@"), false);
  });
});

describe("Unified Action Receipt MCP integration (blocked, crash, timeout, redaction, no blind retry)", () => {
  it("returns structured blocked and unknown receipts without duplicate dispatch on crash/timeout", async () => {
    const prevAllowlist = process.env.MACOS_CONTROL_ALLOWLIST;
    const prevMode = process.env.MACOS_CONTROL_INPUT_MODE;
    process.env.MACOS_CONTROL_ALLOWLIST = "TextEdit";
    process.env.MACOS_CONTROL_INPUT_MODE = "background_strict";

    // Fake CdpManager that counts act() calls to verify zero blind retries on unknown/timeout/crash
    let actCallCount = 0;
    const fakeCdp = new CdpManager();
    fakeCdp.act = async () => {
      actCallCount += 1;
      if (actCallCount === 1) {
        throw new NativeBridgeError("CDP_BROWSER_CRASHED", "Managed Chrome exited unexpectedly");
      }
      throw new NativeBridgeError("CDP_TIMEOUT", "Timed out waiting for Input.dispatchMouseEvent");
    };

    const server = createMacosControlServer({ cdpManager: fakeCdp });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v020-receipt-test", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // 1. Blocked foreground action in background_strict -> blocked / not_run
      const mouseRes = await client.callTool({
        name: "mouse_action",
        arguments: { action: "click", windowId: 1, x: 10, y: 10 },
      });
      assert.equal(Boolean(mouseRes.isError), true);
      const mouseReceipt = JSON.parse((mouseRes.content as Array<{ text: string }>)[0].text);
      assert.equal(mouseReceipt.backend, "foreground");
      assert.equal(mouseReceipt.executionStatus, "blocked");
      assert.equal(mouseReceipt.verificationStatus, "not_run");
      assert.equal(mouseReceipt.resultCode, "BACKGROUND_INPUT_UNSUPPORTED");

      // 2. Blocked AX stale snapshot -> blocked / not_run
      const axRes = await client.callTool({
        name: "ax_action",
        arguments: { snapshotId: "snap_missing", elementId: "el_1", action: "press" },
      });
      assert.equal(Boolean(axRes.isError), true);
      const axReceipt = JSON.parse((axRes.content as Array<{ text: string }>)[0].text);
      assert.equal(axReceipt.backend, "ax");
      assert.equal(axReceipt.executionStatus, "blocked");
      assert.equal(axReceipt.verificationStatus, "not_run");
      assert.equal(axReceipt.resultCode, "STALE_SNAPSHOT");

      // 3. CDP browser crash -> unknown / inconclusive / safeToRetry: false, single dispatch only
      const crashRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId: "cdp_1", action: "click", selector: "#submit" },
      });
      assert.equal(Boolean(crashRes.isError), true);
      const crashReceipt = JSON.parse((crashRes.content as Array<{ text: string }>)[0].text);
      assert.equal(crashReceipt.backend, "cdp");
      assert.equal(crashReceipt.executionStatus, "unknown");
      assert.equal(crashReceipt.verificationStatus, "inconclusive");
      assert.equal(crashReceipt.safeToRetry, false);
      assert.equal(actCallCount, 1);

      // 4. CDP timeout -> unknown / inconclusive / safeToRetry: false, single dispatch only
      const timeoutRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId: "cdp_1", action: "text_input", selector: "input[name='password']", text: "TopSecret99" },
      });
      assert.equal(Boolean(timeoutRes.isError), true);
      const timeoutText = (timeoutRes.content as Array<{ text: string }>)[0].text;
      assert.equal(timeoutText.includes("TopSecret99"), false);
      const timeoutReceipt = JSON.parse(timeoutText);
      assert.equal(timeoutReceipt.executionStatus, "unknown");
      assert.equal(timeoutReceipt.verificationStatus, "inconclusive");
      assert.equal(timeoutReceipt.safeToRetry, false);
      assert.equal(actCallCount, 2);

      // 5. Blocked cdp_navigate with sensitive URL query -> redacted in target & error
      const navRes = await client.callTool({
        name: "cdp_navigate",
        arguments: { sessionId: "cdp_1", url: "file:///tmp/auth?token=leakedTokenVal" },
      });
      assert.equal(Boolean(navRes.isError), true);
      const navText = (navRes.content as Array<{ text: string }>)[0].text;
      assert.equal(navText.includes("leakedTokenVal"), false);
      const navReceipt = JSON.parse(navText);
      assert.equal(navReceipt.backend, "cdp");
      assert.equal(navReceipt.executionStatus, "blocked");
      assert.equal(navReceipt.verificationStatus, "not_run");
      // 6. All remaining foreground tools (focus_app, keyboard_action) emit unified blocked receipts in background_strict
      const focusRes = await client.callTool({ name: "focus_app", arguments: { appName: "TextEdit" } });
      assert.equal(Boolean(focusRes.isError), true);
      const focusReceipt = JSON.parse((focusRes.content as Array<{ text: string }>)[0].text);
      assert.equal(focusReceipt.backend, "foreground");
      assert.equal(focusReceipt.executionStatus, "blocked");
      assert.equal(focusReceipt.verificationStatus, "not_run");
      assert.equal(focusReceipt.safeToRetry, false);

      const kbRes = await client.callTool({
        name: "keyboard_action",
        arguments: { action: "type_text", text: "SecretKeystrokeValue" },
      });
      assert.equal(Boolean(kbRes.isError), true);
      const kbText = (kbRes.content as Array<{ text: string }>)[0].text;
      assert.equal(kbText.includes("SecretKeystrokeValue"), false);
      const kbReceipt = JSON.parse(kbText);
      assert.equal(kbReceipt.backend, "foreground");
      assert.equal(kbReceipt.executionStatus, "blocked");
      assert.equal(kbReceipt.verificationStatus, "not_run");
      assert.equal(kbReceipt.safeToRetry, false);
    } finally {
      if (prevAllowlist === undefined) delete process.env.MACOS_CONTROL_ALLOWLIST;
      else process.env.MACOS_CONTROL_ALLOWLIST = prevAllowlist;
      if (prevMode === undefined) delete process.env.MACOS_CONTROL_INPUT_MODE;
      else process.env.MACOS_CONTROL_INPUT_MODE = prevMode;
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  });

  it("handles real HTTP navigation + CDP action receipt end-to-end", async () => {
    const srv = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
      const s = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><head><title>ReceiptTest</title></head><body>" +
            "<button id='b' onclick='document.title=\"Clicked\"'>Go</button>" +
            "<input id='x' type='password' oninput='document.title=this.value' />" +
            "</body></html>"
        );
      });
      s.listen(0, "127.0.0.1", () => {
        const addr = s.address() as { port: number };
        resolve({ url: `http://127.0.0.1:${addr.port}/`, close: () => new Promise((r) => s.close(() => r())) });
      });
    });

    const server = createMacosControlServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v020-live-cdp", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId = "";
    try {
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
      const startData = JSON.parse((startRes.content as Array<{ text: string }>)[0].text);
      sessionId = startData.sessionId;

      const navRes = await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });
      const navReceipt = JSON.parse((navRes.content as Array<{ text: string }>)[0].text);
      assert.equal(navReceipt.executionStatus, "dispatched");
      assert.equal(navReceipt.verificationStatus, "passed");
      assert.equal(navReceipt.resultCode, "VERIFIED_SUCCESS");
      assert.ok(navReceipt.actionId.startsWith("act_cdp_"));

      const clickRes = await client.callTool({ name: "cdp_action", arguments: { sessionId, action: "click", selector: "#b" } });
      const clickReceipt = JSON.parse((clickRes.content as Array<{ text: string }>)[0].text);
      assert.equal(clickReceipt.executionStatus, "dispatched");
      assert.equal(clickReceipt.verificationStatus, "passed");
      assert.equal(clickReceipt.evidence.title, "Clicked");

      // Password field detected via DOM metadata (type='password' on #x with no sensitive keyword in selector)
      const pwRes = await client.callTool({
        name: "cdp_action",
        arguments: { sessionId, action: "text_input", selector: "#x", text: "DomPwSecret99" },
      });
      const pwText = (pwRes.content as Array<{ text: string }>)[0].text;
      assert.equal(pwText.includes("DomPwSecret99"), false, "Password input must be redacted from receipt and details");
      const pwReceipt = JSON.parse(pwText);
      assert.equal(pwReceipt.executionStatus, "dispatched");
      assert.equal(pwReceipt.verificationStatus, "passed");
      assert.equal(pwReceipt.details.isPasswordField, true);
      assert.equal(pwReceipt.details.title, "[REDACTED]");
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      await srv.close();
    }
  });
});
