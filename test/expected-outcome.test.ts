import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CdpManager } from "../src/cdp.js";
import { NativeBridgeError } from "../src/native-bridge.js";
import { CdpActionInputSchema, CdpNavigateInputSchema, ExpectedOutcomeSchema } from "../src/schemas.js";
import { createMacosControlServer } from "../src/server.js";

function startExpectedOutcomeFixtureServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const page1Html = `<!doctype html>
  <html><head><title>Fixture1</title>
  <style>.hidden{display:none}</style>
  </head><body>
    <span id="clock">0</span>
    <span id="status">IDLE</span>
    <span id="counter">0</span>
    <div id="panel" class="hidden">PanelVisible</div>
    <div id="async-box" class="hidden">AsyncPending</div>
    <ul id="list"><li class="item">one</li></ul>
    <input id="pw" type="password" oninput="document.title=this.value" />
    <button id="show-btn" onclick="document.getElementById('panel').classList.remove('hidden'); document.getElementById('status').textContent='DONE';">Show</button>
    <button id="hide-btn" onclick="document.getElementById('panel').classList.add('hidden');">Hide</button>
    <button id="async-btn" onclick="setTimeout(()=>{ document.getElementById('async-box').classList.remove('hidden'); document.getElementById('async-box').textContent='ASYNC_OK'; }, 180);">Async</button>
    <button id="count-btn" onclick="const c=document.getElementById('counter'); c.textContent=String(Number(c.textContent)+1); const li=document.createElement('li'); li.className='item'; li.textContent='two'; document.getElementById('list').appendChild(li);">Count</button>
    <button id="noop-btn">Noop</button>
    <a id="nav-link" href="/page2">GoPage2</a>
    <script>
      let ticks = 0;
      setInterval(() => { ticks++; document.getElementById("clock").textContent = String(ticks); }, 25);
    </script>
  </body></html>`;

  const page2Html = `<!doctype html>
  <html><head><title>Page2</title></head><body>
    <h1 id="p2-heading">ArrivedPage2</h1>
  </body></html>`;

  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      if (req.url === "/page2") {
        res.end(page2Html);
      } else {
        res.end(page1Html);
      }
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

describe("Expected Outcome schema & pre-dispatch validation", () => {
  it("validates typed conditions, defaults, bounds, and rejects invalid regex or bounds before dispatch", () => {
    const parsed = ExpectedOutcomeSchema.parse({
      condition: { type: "element_visible", selector: "#panel" },
    });
    assert.equal(parsed.mode, "final_state");
    assert.equal(parsed.timeoutMs, 2000);
    assert.equal(parsed.pollIntervalMs, 50);

    assert.equal(
      ExpectedOutcomeSchema.safeParse({
        condition: { type: "url_matches", pattern: "/page2", matchMode: "regex" },
      }).success,
      false
    );
    assert.equal(
      ExpectedOutcomeSchema.safeParse({
        condition: { type: "url_matches", pattern: "/page2", matchMode: "exact" },
      }).success,
      true
    );
    assert.equal(
      ExpectedOutcomeSchema.safeParse({
        timeoutMs: 50000,
        condition: { type: "element_visible", selector: "#panel" },
      }).success,
      false
    );
    assert.equal(
      ExpectedOutcomeSchema.safeParse({
        condition: { type: "element_count", selector: ".item", count: -1 },
      }).success,
      false
    );
    assert.equal(
      CdpNavigateInputSchema.safeParse({
        url: "https://example.com",
        expectedOutcome: { condition: { type: "url_matches", pattern: "example.com" } },
      }).success,
      true
    );
    assert.equal(
      CdpActionInputSchema.safeParse({
        action: "click",
        selector: "#btn",
        expectedOutcome: { mode: "state_transition", condition: { type: "text_equals", selector: "#s", text: "OK" } },
      }).success,
      true
    );
  });

  it("blocks invalid expectedOutcome before dispatch and returns inconclusive on verification disconnect", async () => {
    const mgr = new CdpManager();
    await assert.rejects(
      () =>
        mgr.act({
          action: "click",
          selector: "#btn",
          expectedOutcome: {
            mode: "final_state",
            timeoutMs: 100,
            pollIntervalMs: 50,
            condition: { type: "url_matches", pattern: "http://example.com", matchMode: "regex" as unknown as "exact" },
          },
        }),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "INVALID_ARGS"
    );

    // Invalid CSS selector rejected before dispatch (no Input.dispatchMouseEvent called)
    const mgrBadSel = new CdpManager();
    let badSelDispatched = false;
    (mgrBadSel as unknown as { getSession: () => unknown }).getSession = () => ({
      sessionId: "cdp_mock_sel",
      crashed: false,
      queue: Promise.resolve(),
    });
    (mgrBadSel as unknown as { getConnection: () => Promise<unknown> }).getConnection = async () => ({
      tabId: "tab_1",
      conn: {
        send: async (method: string) => {
          if (method === "Input.dispatchMouseEvent") badSelDispatched = true;
          if (method === "Runtime.evaluate") {
            return {
              exceptionDetails: { text: "SyntaxError: Failed to execute 'querySelector' on 'Document': 'div[[[' is not a valid selector." },
            };
          }
          return { result: { value: false } };
        },
      },
    });
    await assert.rejects(
      () =>
        mgrBadSel.act({
          action: "click",
          x: 10,
          y: 10,
          expectedOutcome: {
            mode: "state_transition",
            timeoutMs: 200,
            pollIntervalMs: 50,
            condition: { type: "element_hidden", selector: "div[[[" },
          },
        }),
      (e: unknown) => e instanceof NativeBridgeError && e.code === "INVALID_ARGS"
    );
    assert.equal(badSelDispatched, false, "Invalid CSS selector must fail before dispatch");

    // Simulate disconnect during post-action verification: dispatch occurs once, verification returns inconclusive
    let sendCalls = 0;
    const observedTimeouts: number[] = [];
    const fakeConn = {
      send: async (method: string, _params?: Record<string, unknown>, timeoutMs?: number) => {
        sendCalls += 1;
        if (timeoutMs !== undefined) observedTimeouts.push(timeoutMs);
        if (method === "Runtime.evaluate" && sendCalls <= 2) {
          if (sendCalls === 1) {
            return { result: { value: { url: "http://127.0.0.1/", title: "T", scrollX: 0, scrollY: 0, activeTag: "", activeValue: "", selectorValue: "", selectorScrollTop: 0, selectorScrollLeft: 0, isPasswordField: false } } };
          }
          return { result: { value: false } };
        }
        if (method === "Input.dispatchMouseEvent") {
          return {};
        }
        if (method === "Runtime.evaluate" && sendCalls === 5) {
          return { result: { value: { url: "http://127.0.0.1/", title: "T", scrollX: 0, scrollY: 0, activeTag: "", activeValue: "", selectorValue: "", selectorScrollTop: 0, selectorScrollLeft: 0, isPasswordField: false } } };
        }
        throw new NativeBridgeError("CDP_DISCONNECTED", "WebSocket disconnected during verification.");
      },
    };
    const fakeSession = {
      sessionId: "cdp_mock",
      crashed: false,
      queue: Promise.resolve(),
    };
    (mgr as unknown as { getSession: () => unknown }).getSession = () => fakeSession;
    (mgr as unknown as { getConnection: () => Promise<unknown> }).getConnection = async () => ({
      tabId: "tab_1",
      conn: fakeConn,
    });

    const res = await mgr.act({
      action: "click",
      x: 10,
      y: 10,
      expectedOutcome: {
        mode: "state_transition",
        timeoutMs: 200,
        pollIntervalMs: 50,
        condition: { type: "element_visible", selector: "#done" },
      },
    });
    assert.equal(res.verificationStatus, "inconclusive");
    assert.equal(res.verified, false);
    assert.equal(res.resultCode, "ACTION_DISPATCHED_UNVERIFIED");
    assert.equal(res.expectedOutcome?.status, "inconclusive");
    assert.ok(observedTimeouts.some((t) => t <= 200), "Observation timeout must be bounded by expectedOutcome.timeoutMs");
  });
});

describe("Expected Outcome live CDP end-to-end", () => {
  it("verifies live CDP conditions, transitions, async updates, timeouts without duplicate dispatch, navigation, and redaction", async () => {
    const srv = await startExpectedOutcomeFixtureServer();
    const server = createMacosControlServer();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "v021-expected-outcome-e2e", version: "1.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(st), client.connect(ct)]);

    let sessionId = "";
    try {
      const startRes = await client.callTool({ name: "cdp_session", arguments: { action: "start" } });
      sessionId = JSON.parse((startRes.content as Array<{ text: string }>)[0].text).sessionId;

      // 1. Backward compatibility when expectedOutcome is omitted
      const plainNav = JSON.parse(
        ((await client.callTool({ name: "cdp_navigate", arguments: { sessionId, url: `${srv.baseUrl}/` } })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(plainNav.executionStatus, "dispatched");
      assert.equal(plainNav.verificationStatus, "passed");
      assert.equal(plainNav.evidence.expectedOutcome, undefined);

      // 2. Security boundary: expectedOutcome cannot bypass inputMode restriction
      const secErr = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "click",
          selector: "#show-btn",
          inputMode: "foreground",
          expectedOutcome: { condition: { type: "element_visible", selector: "#panel" } },
        },
      });
      assert.equal(Boolean(secErr.isError), true);

      // 3. Final-state vs state-transition when already true before dispatch (#status is already 'IDLE')
      const alreadyTrueFinal = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: { mode: "final_state", condition: { type: "text_equals", selector: "#status", text: "IDLE" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(alreadyTrueFinal.verificationStatus, "passed");
      assert.equal(alreadyTrueFinal.evidence.expectedOutcome.preSatisfied, true);

      const alreadyTrueTransition = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: { mode: "state_transition", condition: { type: "text_equals", selector: "#status", text: "IDLE" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(alreadyTrueTransition.executionStatus, "dispatched");
      assert.equal(alreadyTrueTransition.verificationStatus, "failed");
      assert.equal(alreadyTrueTransition.verified, false);
      assert.equal(alreadyTrueTransition.resultCode, "ACTION_DISPATCHED_UNVERIFIED");

      // 4. Expected outcome becomes true after action (state_transition: #panel hidden -> visible)
      const showRes = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#show-btn",
            expectedOutcome: { mode: "state_transition", condition: { type: "element_visible", selector: "#panel" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(showRes.executionStatus, "dispatched");
      assert.equal(showRes.verificationStatus, "passed");
      assert.equal(showRes.verified, true);
      assert.equal(showRes.evidence.expectedOutcome.preSatisfied, false);
      assert.equal(showRes.evidence.expectedOutcome.postSatisfied, true);

      // 5. element_hidden after clicking #hide-btn, and on missing element (#does-not-exist)
      const hideRes = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#hide-btn",
            expectedOutcome: { mode: "state_transition", condition: { type: "element_hidden", selector: "#panel" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(hideRes.verificationStatus, "passed");

      const missingHidden = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: { mode: "final_state", condition: { type: "element_hidden", selector: "#does-not-exist" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(missingHidden.verificationStatus, "passed");

      // element_count with 0 (positive) and value_equals on unsupported <div> (negative)
      const zeroCount = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: { mode: "final_state", condition: { type: "element_count", selector: ".nonexistent", count: 0 } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(zeroCount.verificationStatus, "passed");

      const unsupportedVal = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: {
              mode: "final_state",
              timeoutMs: 120,
              condition: { type: "value_equals", selector: "#status", value: "IDLE" },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(unsupportedVal.verificationStatus, "failed");

      // 6. Delayed asynchronous UI update (180ms delay)
      const asyncRes = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#async-btn",
            expectedOutcome: {
              mode: "state_transition",
              timeoutMs: 1500,
              pollIntervalMs: 40,
              condition: { type: "text_equals", selector: "#async-box", text: "ASYNC_OK" },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(asyncRes.verificationStatus, "passed");
      assert.ok(asyncRes.evidence.expectedOutcome.attempts >= 2);

      // 7. Unrelated DOM mutation (#clock ticking every 25ms) + never-satisfied outcome -> failed
      const neverTrue = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: {
              mode: "final_state",
              timeoutMs: 200,
              pollIntervalMs: 40,
              condition: { type: "text_equals", selector: "#status", text: "NEVER" },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(neverTrue.executionStatus, "dispatched");
      assert.equal(neverTrue.verificationStatus, "failed");
      assert.equal(neverTrue.verified, false);
      assert.equal(neverTrue.resultCode, "ACTION_DISPATCHED_UNVERIFIED");

      // 8. Verification timeout without duplicate dispatch (#count-btn increments once: 0 -> 1, expected 99 -> fails, count stays 1)
      const countTimeout = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#count-btn",
            expectedOutcome: {
              mode: "final_state",
              timeoutMs: 200,
              pollIntervalMs: 40,
              condition: { type: "element_count", selector: ".item", count: 99 },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(countTimeout.verificationStatus, "failed");
      const verifyOnce = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#noop-btn",
            expectedOutcome: { mode: "final_state", condition: { type: "text_equals", selector: "#counter", text: "1" } },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(verifyOnce.verificationStatus, "passed");

      // 9. Sensitive expected value redacted (password field value_equals)
      const pwTextRes = await client.callTool({
        name: "cdp_action",
        arguments: {
          sessionId,
          action: "text_input",
          selector: "#pw",
          text: "SecretExpected99",
          expectedOutcome: {
            mode: "state_transition",
            condition: { type: "value_equals", selector: "#pw", value: "SecretExpected99" },
          },
        },
      });
      const pwRaw = (pwTextRes.content as Array<{ text: string }>)[0].text;
      assert.equal(pwRaw.includes("SecretExpected99"), false, "Expected/input secret must not leak in response");
      const pwParsed = JSON.parse(pwRaw);
      assert.equal(pwParsed.verificationStatus, "passed");
      assert.equal(pwParsed.details.isPasswordField, true);

      // 10. Navigation & document replacement with url_matches + text_equals
      const navOutcome = JSON.parse(
        ((await client.callTool({
          name: "cdp_navigate",
          arguments: {
            sessionId,
            url: `${srv.baseUrl}/page2`,
            expectedOutcome: {
              mode: "state_transition",
              timeoutMs: 2000,
              condition: { type: "url_matches", pattern: "/page2", matchMode: "contains" },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(navOutcome.executionStatus, "dispatched");
      assert.equal(navOutcome.verificationStatus, "passed");
      assert.equal(navOutcome.evidence.expectedOutcome.preSatisfied, false);

      // Negative url_matches (exact)
      const navExactFail = JSON.parse(
        ((await client.callTool({
          name: "cdp_action",
          arguments: {
            sessionId,
            action: "click",
            selector: "#p2-heading",
            expectedOutcome: {
              mode: "final_state",
              timeoutMs: 120,
              condition: { type: "url_matches", pattern: `${srv.baseUrl}/wrong`, matchMode: "exact" },
            },
          },
        })).content as Array<{ text: string }>)[0].text
      );
      assert.equal(navExactFail.verificationStatus, "failed");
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
