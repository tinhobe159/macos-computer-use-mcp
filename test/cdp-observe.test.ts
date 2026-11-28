import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CdpManager, type CdpObserveResult } from "../src/cdp.js";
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

function startFixtureServer(html: string): Promise<{ url: string; close: () => Promise<void> }> {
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

describe("cdp_observe v0.3.0 context-aware semantic observation", () => {
  it("prioritizes focused elements and late-appended portal overlays above large forms, reports coverage and feedback, and stays read-only", async () => {
    // Fixture with:
    // - 60 form fields (exceeding maxElements=15)
    // - hidden input + password field + disabled button + readonly field + required/invalid field
    // - visible alert, live region, loading progressbar, validation error
    // - portal listbox appended at the very end of <body>, controlled by aria-expanded="true"
    const inputs = Array.from({ length: 60 }, (_, i) => {
      const idx = i + 1;
      return `<div><label for="f_${idx}">Field ${idx}</label><input id="f_${idx}" name="field_${idx}" type="text" value="val_${idx}" /></div>`;
    }).join("\n");

    const html = `<!doctype html>
    <html><head><title>Large Form & Portal</title>
    <style>
      .portal-menu { position: fixed; top: 80px; left: 20px; width: 220px; background: #fff; border: 1px solid #ccc; z-index: 1000; }
      .offscreen-closed { position: fixed; top: 0; right: -500px; width: 300px; height: 400px; }
    </style>
    </head>
    <body>
      <div role="alert" id="top-alert">Session notice: token=secret_abc_123</div>
      <div role="status" aria-live="polite" id="live-status">3 items pending review</div>
      <div role="progressbar" aria-label="Syncing records" aria-valuenow="40">Loading...</div>

      <form id="main-form" aria-label="Intake Form">
        <input type="hidden" id="csrf-hidden" name="csrf" value="hidden_secret_xyz" />
        <label for="pwd-field">Passcode</label>
        <input id="pwd-field" type="password" value="my-secret-pass" />
        <label for="ro-field">Record Code</label>
        <input id="ro-field" type="text" value="REC-100" readonly />
        <label for="req-field">Required Email</label>
        <input id="req-field" type="email" required aria-invalid="true" aria-describedby="email-hint" aria-errormessage="email-err" value="bad-email" />
        <span id="email-hint">Enter a valid work email</span>
        <span id="email-err">Invalid email format</span>

        <button id="combo-trigger" type="button" role="combobox" aria-expanded="true" aria-controls="portal-listbox">Select Status</button>
        <button id="disabled-btn" type="button" disabled>Disabled Save</button>
        <button id="hidden-css-btn" type="button" style="display:none">Hidden Display</button>
        <button id="hidden-vis-btn" type="button" style="visibility:hidden">Hidden Visibility</button>
        <div aria-hidden="true"><button id="aria-hidden-btn" type="button">Aria Hidden</button></div>

        ${inputs}
      </form>

      <div id="closed-drawer" role="dialog" class="offscreen-closed" aria-hidden="true">
        <button id="drawer-btn" type="button">Closed Drawer Action</button>
      </div>

      <!-- Portal dropdown appended late in document order -->
      <div id="portal-listbox" role="listbox" class="portal-menu" aria-label="Status Options">
        <div id="opt-1" role="option" aria-selected="true" tabindex="0">Option Alpha</div>
        <div id="opt-2" role="option" aria-selected="false" tabindex="-1">Option Beta</div>
      </div>

      <script>
        document.getElementById('f_5').focus();
        window.addEventListener('load', () => {
          window.__mutations = 0;
          new MutationObserver(() => {
            window.__mutations++;
            document.title = 'mutated=' + window.__mutations;
          }).observe(document.body, { childList: true, subtree: true, attributes: true });
        });
      </script>
    </body></html>`;

    const srv = await startFixtureServer(html);
    const server = createMacosControlServer();
    const client = new Client({ name: "cdp-observe-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId: string | undefined;
    try {
      const pre = await probeDesktopState();
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start", headless: true } });
      sessionId = JSON.parse((startRes.content as Array<{ text: string }>)[0].text).sessionId;

      await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });

      // Observe with tight budget (maxElements: 15) on a 65+ element page
      const obsRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, maxElements: 15, scope: "auto" },
      });
      assert.equal(Boolean(obsRes.isError), false);
      const data = JSON.parse((obsRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;

      // 1. Active surface detected as portal listbox with triggerSelector
      assert.equal(data.activeSurface.kind, "listbox");
      assert.equal(data.activeSurface.confidence, "high");
      assert.equal(data.activeSurface.selector, "#portal-listbox");
      assert.equal(data.activeSurface.triggerSelector, "#combo-trigger");

      // 2. Coverage & truncation metadata
      assert.equal(data.coverage.scope, "auto");
      assert.equal(data.coverage.returnedElements, 15);
      assert.equal(data.totalElements, 15);
      assert.ok(data.coverage.matchedElements > 60, `Expected >60 matched elements, got ${data.coverage.matchedElements}`);
      assert.equal(data.coverage.omittedElements, data.coverage.matchedElements - 15);
      assert.equal(data.coverage.truncated, true);

      // 3. Prioritization: focused element (#f_5) is first, followed by portal overlay (#combo-trigger, #opt-1, #opt-2), then invalid (#req-field)
      assert.equal(data.elements[0].selector, "#f_5");
      assert.equal(data.elements[0].focused, true);

      const selectors = data.elements.map((e) => e.selector);
      assert.ok(selectors.includes("#opt-1"), "Portal option 1 must not be omitted despite budget=15");
      assert.ok(selectors.includes("#opt-2"), "Portal option 2 must not be omitted despite budget=15");
      assert.ok(selectors.includes("#combo-trigger"), "Expanded trigger must be prioritized");
      assert.ok(selectors.includes("#req-field"), "Invalid required field must be prioritized");

      const opt1 = data.elements.find((e) => e.selector === "#opt-1")!;
      assert.equal(opt1.role, "option");
      assert.equal(opt1.selected, true);
      assert.equal(opt1.context?.surface, "overlay");

      const reqField = data.elements.find((e) => e.selector === "#req-field")!;
      assert.equal(reqField.required, true);
      assert.equal(reqField.invalid, true);
      assert.equal(reqField.description, "Enter a valid work email");
      assert.equal(reqField.validationMessage, "Invalid email format");
      assert.equal(reqField.context?.form, "Intake Form");

      // 4. Hidden controls & closed drawer must NOT be present
      assert.equal(selectors.includes("#csrf-hidden"), false);
      assert.equal(selectors.includes("#hidden-css-btn"), false);
      assert.equal(selectors.includes("#hidden-vis-btn"), false);
      assert.equal(selectors.includes("#aria-hidden-btn"), false);
      assert.equal(selectors.includes("#drawer-btn"), false);

      // 5. Visible feedback & redaction
      const rawJson = JSON.stringify(data);
      assert.equal(rawJson.includes("secret_abc_123"), false, "Alert token must be redacted");
      assert.equal(rawJson.includes("my-secret-pass"), false, "Password must be redacted");
      assert.equal(rawJson.includes("hidden_secret_xyz"), false, "Hidden input value must never appear");

      assert.ok(data.feedback.some((f) => f.kind === "alert" && f.text.includes("token=[REDACTED]")));
      assert.ok(data.feedback.some((f) => f.kind === "live_region" && f.text.includes("3 items pending review")));
      assert.ok(data.feedback.some((f) => f.kind === "loading" && f.text.includes("Syncing records")));
      assert.ok(data.feedback.some((f) => f.kind === "validation_error" && f.text.includes("Invalid email format")));

      // 6. Explicit scope='selector' to inspect password, readonly, disabled controls
      const scopedRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "selector", selector: "#main-form", maxElements: 10 },
      });
      const scopedData = JSON.parse((scopedRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(scopedData.coverage.scope, "selector");
      const pwdEl = scopedData.elements.find((e) => e.selector === "#pwd-field");
      assert.equal(pwdEl?.value, "[REDACTED]");
      const roEl = scopedData.elements.find((e) => e.selector === "#ro-field");
      assert.equal(roEl?.readOnly, true);
      assert.equal(roEl?.value, "REC-100");
      const disEl = scopedData.elements.find((e) => e.selector === "#disabled-btn");
      assert.equal(disEl?.disabled, true);

      // 6b. Repeat cdp_observe to verify read-only non-interference (no DOM mutations, focus preserved, scroll unchanged)
      const obs2Res = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, maxElements: 15, scope: "auto" },
      });
      const data2 = JSON.parse((obs2Res.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(data2.title, "Large Form & Portal", "cdp_observe must not mutate DOM");
      assert.equal(data2.elements[0].selector, "#f_5");
      assert.equal(data2.elements[0].focused, true);
      assert.deepEqual(data2.elements[0].bounds, data.elements[0].bounds);

      // 7. Read-only & non-interference: desktop state unchanged
      const post = await probeDesktopState();
      assert.equal(post.pid, pre.pid);
      assert.ok(Math.hypot(post.mouseX - pre.mouseX, post.mouseY - pre.mouseY) <= 2);
      assert.equal(post.clipCount, pre.clipCount);
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
      await srv.close();
    }
  });

  it("handles nested dialogs, table-row context for identical buttons, empty-state feedback, and scope selector errors", async () => {
    const html = `<!doctype html>
    <html><head><title>Dialogs & Table</title></head>
    <body>
      <table id="records-table">
        <thead><tr><th>Item</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>
          <tr>
            <td>Record Alpha</td><td>Active</td>
            <td><button type="button" class="row-edit">Edit</button></td>
          </tr>
          <tr>
            <td>Record Beta</td><td>Pending</td>
            <td><button type="button" class="row-edit">Edit</button></td>
          </tr>
        </tbody>
      </table>

      <table id="empty-table">
        <thead><tr><th>Name</th></tr></thead>
        <tbody><tr><td colspan="1">No matching records</td></tr></tbody>
      </table>

      <dialog id="outer-dialog" open aria-label="Outer Settings">
        <button id="outer-btn" type="button">Outer Action</button>
        <dialog id="inner-dialog" open aria-modal="true" aria-label="Confirm Change">
          <button id="inner-confirm" type="button">Confirm</button>
          <button id="inner-cancel" type="button">Cancel</button>
        </dialog>
      </dialog>

      <dialog id="closed-dialog" aria-label="Closed Dialog">
        <button id="closed-dlg-btn" type="button">Should Not Appear</button>
      </dialog>
    </body></html>`;

    const srv = await startFixtureServer(html);
    const server = createMacosControlServer();
    const client = new Client({ name: "cdp-observe-dialog-table", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId: string | undefined;
    try {
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start", headless: true } });
      sessionId = JSON.parse((startRes.content as Array<{ text: string }>)[0].text).sessionId;
      await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });

      // 1. Nested dialog detection: inner-dialog wins over outer-dialog; closed-dialog ignored
      const activeRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "active_surface" },
      });
      const activeData = JSON.parse((activeRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(activeData.activeSurface.kind, "dialog");
      assert.equal(activeData.activeSurface.modal, true);
      assert.equal(activeData.activeSurface.label, "Confirm Change");
      assert.equal(activeData.activeSurface.selector, "#inner-dialog");
      const activeSelectors = activeData.elements.map((e) => e.selector);
      assert.deepEqual(activeSelectors, ["#inner-confirm", "#inner-cancel"]);
      assert.equal(activeSelectors.includes("#closed-dlg-btn"), false);

      // 2. Empty-state feedback detected
      assert.ok(activeData.feedback.some((f) => f.kind === "empty_state" && f.text === "No matching records"));

      // 3. Table rows with identical "Edit" button labels get distinct row context and unique selectors
      const tableRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "selector", selector: "#records-table" },
      });
      const tableData = JSON.parse((tableRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(tableData.elements.length, 2);
      assert.equal(tableData.elements[0].label, "Edit");
      assert.equal(tableData.elements[1].label, "Edit");
      assert.ok(tableData.elements[0].context?.row?.includes("Record Alpha"));
      assert.ok(tableData.elements[1].context?.row?.includes("Record Beta"));
      assert.ok(tableData.elements[0].selector && tableData.elements[1].selector);
      assert.notEqual(tableData.elements[0].selector, tableData.elements[1].selector);

      // 4. Invalid, missing, and ambiguous scope selectors are rejected cleanly
      const ambigRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "selector", selector: ".row-edit" },
      });
      assert.equal(ambigRes.isError, true);
      assert.ok((ambigRes.content as Array<{ text: string }>)[0].text.includes("AMBIGUOUS_TARGET"));

      const missRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "selector", selector: "#missing-scope" },
      });
      assert.equal(missRes.isError, true);
      assert.ok((missRes.content as Array<{ text: string }>)[0].text.includes("STALE_TARGET"));

      const invRes = await client.callTool({
        name: "cdp_observe",
        arguments: { sessionId, scope: "selector", selector: "[bad=" },
      });
      assert.equal(invRes.isError, true);
      assert.ok((invRes.content as Array<{ text: string }>)[0].text.includes("INVALID_ARGS"));
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
      await srv.close();
    }
  });

  it("reports uncertain active surface when multiple competing non-modal dialogs exist without focus, and respects page vs auto scope", async () => {
    const html = `<!doctype html>
    <html><head><title>Competing Surfaces</title></head>
    <body>
      <div id="panel-a" role="dialog" aria-label="Panel A" style="position:fixed;top:10px;left:10px;width:200px;height:100px;">
        <button id="btn-a" type="button">Action A</button>
      </div>
      <div id="panel-b" role="dialog" aria-label="Panel B" style="position:fixed;top:10px;left:240px;width:200px;height:100px;">
        <button id="btn-b" type="button">Action B</button>
      </div>
    </body></html>`;

    const srv = await startFixtureServer(html);
    const server = createMacosControlServer();
    const client = new Client({ name: "cdp-observe-uncertain", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId: string | undefined;
    try {
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start", headless: true } });
      sessionId = JSON.parse((startRes.content as Array<{ text: string }>)[0].text).sessionId;
      await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });

      const obsRes = await client.callTool({ name: "cdp_observe", arguments: { sessionId, scope: "auto" } });
      const data = JSON.parse((obsRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(data.activeSurface.kind, "uncertain");
      assert.equal(data.activeSurface.confidence, "low");
      assert.equal(data.activeSurface.candidatesCount, 2);
      assert.ok(data.activeSurface.uncertainReason);

      const pageRes = await client.callTool({ name: "cdp_observe", arguments: { sessionId, scope: "page" } });
      const pageData = JSON.parse((pageRes.content as Array<{ text: string }>)[0].text) as CdpObserveResult;
      assert.equal(pageData.coverage.scope, "page");
      assert.deepEqual(
        pageData.elements.map((e) => e.selector),
        ["#btn-a", "#btn-b"]
      );
    } finally {
      if (sessionId) {
        await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
      }
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
      await srv.close();
    }
  });

  it("discovers late-appended active portal options even when >1500 background nodes precede them, and redacts secrets + enforces multibyte UTF-8 byte budget", async () => {
    const bgButtons = Array.from({ length: 1600 }, (_, i) => `<button type="button">Bg ${i + 1}</button>`).join("");
    const utf8Text = "Thông báo hệ thống tiếng Việt 🎉 ".repeat(8);

    const html = `<!doctype html>
    <html><head><title>Scan Cap & Privacy</title></head>
    <body>
      <div role="alert" id="sec-alert">Alert token=tok_leak_999 ${utf8Text}</div>
      <div role="status" aria-live="polite" id="sec-live">Status Bearer bearer_leak_777 ${utf8Text}</div>
      <form id="sec-form" aria-label="Form password=pwd_leak_888">
        <label for="sec-inp">Field token=tok_leak_999</label>
        <input id="sec-inp" name="token=tok_leak_999" type="text" value="Bearer bearer_leak_777" aria-describedby="sec-desc" aria-errormessage="sec-err" aria-invalid="true" />
        <span id="sec-desc">Desc password=pwd_leak_888</span>
        <span id="sec-err">Err token=tok_leak_999</span>
        <table><tbody><tr><td>Row password=pwd_leak_888</td><td><button type="button" name="token=tok_leak_999">Edit</button></td></tr></tbody></table>
      </form>
      ${bgButtons}
      <button id="late-trigger" type="button" role="combobox" aria-expanded="true" aria-controls="late-portal">Late Trigger</button>
      <div id="late-portal" role="listbox" aria-label="Late Options" style="position:fixed;top:20px;left:20px;width:200px;background:#fff;z-index:1000">
        <div id="late-opt-1" role="option" tabindex="0">Late Option 1</div>
        <div id="late-opt-2" role="option" tabindex="-1">Late Option 2</div>
      </div>
    </body></html>`;

    const srv = await startFixtureServer(html);
    const mgr = new CdpManager();
    const { sessionId } = await mgr.startSession({ headless: true, trustedMode: "background_strict" });
    try {
      await mgr.navigate({ sessionId, url: srv.url });

      // 1. Scan-budget correctness: >1600 background nodes must NOT starve #late-portal options
      const res = await mgr.observe({ sessionId, maxElements: 20, scope: "auto" });
      assert.equal(res.coverage.scanCapReached, true);
      assert.equal(res.coverage.truncated, true);
      assert.equal(res.coverage.matchedElements, 1500);
      assert.equal(res.coverage.returnedElements, 20);
      assert.equal(res.coverage.omittedElements, 1480);

      const sels = res.elements.map((e) => e.selector);
      assert.ok(sels.includes("#late-trigger"), "Late trigger must be discovered despite >MAX_SCAN_NODES background nodes");
      assert.ok(sels.includes("#late-opt-1"), "Late portal option 1 must be discovered despite >MAX_SCAN_NODES background nodes");
      assert.ok(sels.includes("#late-opt-2"), "Late portal option 2 must be discovered despite >MAX_SCAN_NODES background nodes");

      // 2. Complete serialized redaction across values, labels, descriptions, validation, feedback, context, and selectors
      const scoped = await mgr.observe({ sessionId, scope: "selector", selector: "#sec-form", maxElements: 10 });
      const serialized = JSON.stringify(scoped);
      assert.equal(serialized.includes("tok_leak_999"), false, "tok_leak_999 must be redacted everywhere");
      assert.equal(serialized.includes("pwd_leak_888"), false, "pwd_leak_888 must be redacted everywhere");
      assert.equal(serialized.includes("bearer_leak_777"), false, "bearer_leak_777 must be redacted everywhere");

      // 3. Multibyte UTF-8 byte budget enforcement (min maxPayloadBytes = 4096)
      const bounded = await mgr.observe({ sessionId, maxElements: 100, maxPayloadBytes: 4096 });
      const actualBytes = Buffer.byteLength(JSON.stringify(bounded, null, 2), "utf8");
      assert.ok(actualBytes <= 4096, `Expected <= 4096 UTF-8 bytes, got ${actualBytes}`);
      assert.equal(bounded.coverage.truncated, true);
    } finally {
      await mgr.closeSession(sessionId).catch(() => {});
      await srv.close();
    }
  });
});
