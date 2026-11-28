#!/usr/bin/env node
/**
 * Before/After Benchmark: v0.2.2 vs v0.3.0 cdp_observe
 *
 * Compares unmodified v0.2.2 CdpManager.observe against v0.3.0 CdpManager.observe
 * using the same browser binary, local HTTP fixtures, and Node.js runtime.
 */
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { CdpManager } from "../dist/cdp.js";

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[idx] * 100) / 100;
}

function summarize(values) {
  return {
    samples: values.length,
    medianMs: percentile(values, 50),
    p95Ms: percentile(values, 95),
  };
}

function startServer(routes) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const html = routes[req.url || "/"] || routes["/"];
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

// Synthetic, sanitized fixtures (zero real patient data)
const fields120 = Array.from({ length: 120 }, (_, i) => {
  const n = i + 1;
  return `<div><label for="f_${n}">Field ${n}</label><input id="f_${n}" name="field_${n}" type="text" value="v_${n}" /></div>`;
}).join("\n");

const LARGE_FORM_PORTAL_HTML = `<!doctype html>
<html><head><title>Large Form + Portal</title></head>
<body>
  <div role="alert" id="banner-alert">Please review highlighted fields before saving.</div>
  <div role="status" aria-live="polite" id="save-status">Draft autosaved</div>
  <form id="intake-form" aria-label="Record Intake">
    <label for="req-code">Record Code</label>
    <input id="req-code" type="text" required aria-invalid="true" aria-errormessage="req-err" value="" />
    <span id="req-err">Record Code is required</span>
    <button id="status-combo" type="button" role="combobox" aria-expanded="true" aria-controls="status-portal">Status</button>
    ${fields120}
    <button id="submit-btn" type="submit">Save Record</button>
  </form>
  <div id="status-portal" role="listbox" aria-label="Status Options" style="position:fixed;top:60px;left:20px;width:200px;background:#fff;z-index:1000">
    <div id="opt-1" role="option" aria-selected="false" tabindex="0">Open</div>
    <div id="opt-2" role="option" aria-selected="false" tabindex="-1">In Progress</div>
    <div id="opt-3" role="option" aria-selected="false" tabindex="-1">Completed</div>
    <div id="opt-4" role="option" aria-selected="false" tabindex="-1">Archived</div>
  </div>
  <script>document.getElementById('f_10').focus();</script>
</body></html>`;

const TABLE_ROWS_HTML = `<!doctype html>
<html><head><title>Table Context</title></head>
<body>
  <table id="worklist">
    <thead><tr><th>Code</th><th>Assignee</th><th>Status</th><th>Action</th></tr></thead>
    <tbody>
      <tr><td>REC-001</td><td>Staff A</td><td>Pending</td><td><button type="button">Edit</button></td></tr>
      <tr><td>REC-002</td><td>Staff B</td><td>Active</td><td><button type="button">Edit</button></td></tr>
      <tr><td>REC-003</td><td>Staff C</td><td>Review</td><td><button type="button">Edit</button></td></tr>
    </tbody>
  </table>
</body></html>`;

async function measureVersion(label, CdpMgrClass, baseUrl, samples = 20) {
  const mgr = new CdpMgrClass();
  const { sessionId } = await mgr.startSession({ headless: true, trustedMode: "background_strict" });
  try {
    // Fixture 1: Large Form + Portal (maxElements = 20)
    await mgr.navigate({ sessionId, url: `${baseUrl}/form` });
    const formLatencies = [];
    let formSample = null;
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      const res = await mgr.observe({ sessionId, maxElements: 20 });
      formLatencies.push(performance.now() - t0);
      if (i === 0) formSample = res;
    }

    const portalOptionIds = ["#opt-1", "#opt-2", "#opt-3", "#opt-4"];
    const returnedSelectors = new Set(formSample.elements.map((e) => e.selector).filter(Boolean));
    const overlayCovered = portalOptionIds.filter((id) => returnedSelectors.has(id)).length;
    const relevantTargets = ["#f_10", "#status-combo", "#req-code", ...portalOptionIds];
    const relevantCovered = relevantTargets.filter((id) => returnedSelectors.has(id)).length;
    const feedbackCount = Array.isArray(formSample.feedback) ? formSample.feedback.length : 0;
    const formBytes = Buffer.byteLength(JSON.stringify(formSample, null, 2), "utf8");

    // Execute actual Workflow 1: Select "Completed" (#opt-3) from portal listbox
    let portalToolCalls = 0;
    const obsPortal = await mgr.observe({ sessionId, maxElements: 20 });
    portalToolCalls += 1;
    const opt3 = obsPortal.elements.find((e) => e.label === "Completed" && e.selector);
    let portalCompletedWithoutScreenshot = false;
    if (opt3) {
      await mgr.act({ sessionId, action: "click", selector: opt3.selector });
      portalToolCalls += 1;
      portalCompletedWithoutScreenshot = true;
    } else {
      await mgr.screenshot({ sessionId });
      portalToolCalls += 1;
      // Fallback click using known fixture option after visual inspection
      await mgr.act({ sessionId, action: "click", selector: "#opt-3" });
      portalToolCalls += 1;
    }

    // Fixture 2: Table with identical "Edit" buttons
    await mgr.navigate({ sessionId, url: `${baseUrl}/table` });
    const tableLatencies = [];
    let tableSample = null;
    for (let i = 0; i < samples; i++) {
      const t0 = performance.now();
      const res = await mgr.observe({ sessionId, maxElements: 20 });
      tableLatencies.push(performance.now() - t0);
      if (i === 0) tableSample = res;
    }
    const tableRowContextCorrect = tableSample.elements.filter(
      (e) => e.label === "Edit" && e.context && typeof e.context.row === "string" && e.context.row.includes("REC-")
    ).length;
    const tableBytes = Buffer.byteLength(JSON.stringify(tableSample, null, 2), "utf8");

    // Execute actual Workflow 2: Click "Edit" for row REC-002
    let tableToolCalls = 0;
    const obsTable = await mgr.observe({ sessionId, maxElements: 20 });
    tableToolCalls += 1;
    const rec2Edit = obsTable.elements.find(
      (e) => e.label === "Edit" && e.context && typeof e.context.row === "string" && e.context.row.includes("REC-002") && e.selector
    );
    let tableCompletedWithoutScreenshot = false;
    if (rec2Edit) {
      await mgr.act({ sessionId, action: "click", selector: rec2Edit.selector });
      tableToolCalls += 1;
      tableCompletedWithoutScreenshot = true;
    } else {
      await mgr.screenshot({ sessionId });
      tableToolCalls += 1;
      await mgr.act({ sessionId, action: "click", selector: "#worklist tbody tr:nth-child(2) button" });
      tableToolCalls += 1;
    }

    const hasFeedbackInFirstObserve = feedbackCount >= 3;

    return {
      version: label,
      methodology: "Server-side CdpManager.observe() latency (CDP Runtime.evaluate + Node.js sanitization/budgeting); workflow tool calls actually executed against fixture.",
      samplesPerFixture: samples,
      largeFormPortal: {
        relevantTargetCoverage: `${relevantCovered}/${relevantTargets.length}`,
        activeOverlayOptionCoverage: `${overlayCovered}/${portalOptionIds.length}`,
        visibleFeedbackItems: feedbackCount,
        payloadBytes: formBytes,
        serverObserveLatencyMs: summarize(formLatencies),
        executedPortalWorkflowCalls: portalToolCalls,
        portalCompletedWithoutScreenshot,
      },
      tableContext: {
        rowContextCorrectness: `${tableRowContextCorrect}/3`,
        payloadBytes: tableBytes,
        serverObserveLatencyMs: summarize(tableLatencies),
        executedTableWorkflowCalls: tableToolCalls,
        tableCompletedWithoutScreenshot,
      },
      feedbackWorkflow: {
        visibleFeedbackDetectableWithoutScreenshot: hasFeedbackInFirstObserve,
      },
    };
  } finally {
    await mgr.closeSession(sessionId).catch(() => {});
  }
}

async function main() {
  const v022Path = process.argv[2];
  if (!v022Path) {
    console.error("Usage: node scripts/benchmark-cdp-observe.mjs /path/to/v022/dist/cdp.js");
    process.exit(1);
  }
  const { CdpManager: V022CdpManager } = await import(pathToFileURL(path.resolve(v022Path)).href);
  const srv = await startServer({
    "/form": LARGE_FORM_PORTAL_HTML,
    "/table": TABLE_ROWS_HTML,
  });

  try {
    const before = await measureVersion("v0.2.2", V022CdpManager, srv.url, 20);
    const after = await measureVersion("v0.3.0", CdpManager, srv.url, 20);
    console.log(JSON.stringify({ before, after }, null, 2));
  } finally {
    await srv.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
