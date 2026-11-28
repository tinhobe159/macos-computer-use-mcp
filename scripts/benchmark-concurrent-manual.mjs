#!/usr/bin/env node
/**
 * Manual Concurrent-Human Non-Interference Benchmark
 *
 * Run ONLY with explicit operator participation:
 *   npm run benchmark:concurrent-manual
 *
 * During the 10-second window, the human operator should actively:
 * - Move the mouse cursor
 * - Type in a separate window (e.g. TextEdit/Notes)
 * - Switch apps (Cmd+Tab)
 * - Copy/paste on the clipboard (Cmd+C / Cmd+V)
 *
 * Meanwhile, the MCP server executes background-strict CDP actions on an isolated
 * headless Chrome session. Because human activity and agent activity overlap,
 * any desktop event whose attribution cannot be proven is reported as INCONCLUSIVE.
 */
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMacosControlServer } from "../dist/server.js";

function startServer() {
  const html = `<!doctype html><html><body>
    <span id="cnt">0</span>
    <button id="b" onclick="const c=document.getElementById('cnt');c.textContent=String(Number(c.textContent)+1)">Go</button>
  </body></html>`;
  return new Promise((resolve) => {
    const s = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(html);
    });
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      resolve({ url: `http://127.0.0.1:${addr.port}/`, close: () => new Promise((r) => s.close(() => r())) });
    });
  });
}

async function main() {
  console.log("Starting 10-second concurrent-human background CDP benchmark.");
  console.log("Operator: please type, move mouse, switch apps, and copy/paste in another app now...");

  const srv = await startServer();
  const server = createMacosControlServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "concurrent-manual-bench", version: "1.0.0" }, { capabilities: {} });
  await Promise.all([server.connect(st), client.connect(ct)]);

  let sessionId = "";
  let passed = 0;
  let total = 0;
  try {
    const s = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
    sessionId = JSON.parse(s.content[0].text).sessionId;
    await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: srv.url } });

    const endAt = Date.now() + 10_000;
    while (Date.now() < endAt) {
      total += 1;
      const r = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "#b",
          expectedOutcome: { mode: "state_transition", condition: { type: "text_equals", selector: "#cnt", text: String(total) } },
        },
      });
      const receipt = JSON.parse(r.content[0].text);
      if (receipt.verificationStatus === "passed") passed += 1;
      await new Promise((res) => setTimeout(res, 250));
    }
  } finally {
    if (sessionId) await client.callTool({ name: "cdp_session", arguments: { action: "close", sessionId } }).catch(() => {});
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await srv.close();
  }

  console.log(
    JSON.stringify(
      {
        cdpActionsAttempted: total,
        cdpActionsVerified: passed,
        humanDesktopAttribution: "INCONCLUSIVE (operator must confirm zero unintended characters/clicks/clipboard corruption in their active app)",
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
