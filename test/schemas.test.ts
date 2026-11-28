import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  AXActionInputSchema,
  CaptureWindowInputSchema,
  CdpObserveInputSchema,
  FocusAppInputSchema,
  KeyboardActionInputSchema,
  MouseActionInputSchema,
  ObserveWindowInputSchema,
} from "../src/schemas.js";
import { createMacosControlServer } from "../src/server.js";

describe("MCP input schemas", () => {
  it("validates capture_window requires positive integer windowId", () => {
    assert.equal(CaptureWindowInputSchema.safeParse({ windowId: 123 }).success, true);
    assert.equal(CaptureWindowInputSchema.safeParse({ windowId: -5 }).success, false);
    assert.equal(CaptureWindowInputSchema.safeParse({ windowId: 1.5 }).success, false);
  });

  it("validates focus_app requires at least one identifier", () => {
    assert.equal(FocusAppInputSchema.safeParse({}).success, false);
    assert.equal(FocusAppInputSchema.safeParse({ appName: "TextEdit" }).success, true);
    assert.equal(FocusAppInputSchema.safeParse({ bundleId: "com.apple.TextEdit" }).success, true);
    assert.equal(FocusAppInputSchema.safeParse({ windowId: 42 }).success, true);
  });

  it("validates mouse_action requires windowId when coordinateSpace is window or image_pixels", () => {
    assert.equal(MouseActionInputSchema.safeParse({ action: "click", x: 10, y: 20 }).success, false);
    assert.equal(
      MouseActionInputSchema.safeParse({ action: "click", coordinateSpace: "image_pixels", x: 10, y: 20 }).success,
      false
    );
    assert.equal(
      MouseActionInputSchema.safeParse({ action: "click", coordinateSpace: "image_pixels", windowId: 42, x: 100, y: 200 }).success,
      true
    );
    assert.equal(
      MouseActionInputSchema.safeParse({ action: "click", windowId: 42, x: 10, y: 20 }).success,
      true
    );
    assert.equal(
      MouseActionInputSchema.safeParse({ action: "click", coordinateSpace: "screen", x: 10, y: 20 }).success,
      true
    );
  });

  it("validates mouse_action drag requires endX and endY", () => {
    assert.equal(
      MouseActionInputSchema.safeParse({ action: "drag", windowId: 42, x: 10, y: 20 }).success,
      false
    );
    assert.equal(
      MouseActionInputSchema.safeParse({
        action: "drag",
        windowId: 42,
        x: 10,
        y: 20,
        endX: 100,
        endY: 120,
      }).success,
      true
    );
  });

  it("validates keyboard_action requires text for type_text/paste_text and key for key_press", () => {
    assert.equal(KeyboardActionInputSchema.safeParse({ action: "type_text" }).success, false);
    assert.equal(KeyboardActionInputSchema.safeParse({ action: "type_text", text: "hello" }).success, true);
    assert.equal(KeyboardActionInputSchema.safeParse({ action: "paste_text" }).success, false);
    assert.equal(
      KeyboardActionInputSchema.safeParse({
        action: "paste_text",
        text: "Xin chào tiếng Việt! 🎉",
        windowId: 42,
        pasteDelayMs: 300,
      }).success,
      true
    );
    assert.equal(
      KeyboardActionInputSchema.safeParse({
        action: "paste_text",
        text: "bad",
        pasteDelayMs: 10,
      }).success,
      false
    );
    assert.equal(KeyboardActionInputSchema.safeParse({ action: "key_press" }).success, false);
    assert.equal(
      KeyboardActionInputSchema.safeParse({
        action: "key_press",
        key: "c",
        modifiers: ["cmd"],
      }).success,
      true
    );
  });

  it("validates observe_window bounds and defaults", () => {
    const parsed = ObserveWindowInputSchema.parse({ windowId: 123 });
    assert.equal(parsed.maxDepth, 6);
    assert.equal(parsed.maxNodes, 150);
    assert.equal(parsed.maxPayloadBytes, 65536);
    assert.equal(parsed.includeBounds, true);
    assert.equal(ObserveWindowInputSchema.safeParse({ windowId: 123, maxNodes: 9999 }).success, false);
  });

  it("validates ax_action requires text for set_value and defaults coordinateFallback to false", () => {
    const parsedPress = AXActionInputSchema.parse({ snapshotId: "snap_1", elementId: "el_1", action: "press" });
    assert.equal(parsedPress.coordinateFallback, false);
    assert.equal(
      AXActionInputSchema.safeParse({ snapshotId: "snap_1", elementId: "el_1", action: "set_value" }).success,
      false
    );
    assert.equal(
      AXActionInputSchema.safeParse({
        snapshotId: "snap_1",
        elementId: "el_1",
        action: "set_value",
        text: "hello",
      }).success,
      true
    );
  });
  it("validates cdp_observe scope and selector rules", () => {
    const def = CdpObserveInputSchema.parse({});
    assert.equal(def.scope, "auto");
    assert.equal(def.maxElements, 100);
    assert.equal(CdpObserveInputSchema.safeParse({ scope: "selector" }).success, false);
    assert.equal(CdpObserveInputSchema.safeParse({ scope: "page", selector: "#form" }).success, false);
    assert.equal(CdpObserveInputSchema.safeParse({ scope: "selector", selector: "#form" }).success, true);
    assert.equal(CdpObserveInputSchema.safeParse({ scope: "active_surface" }).success, true);
  });
});

describe("MCP tool schema discovery & runtime cross-field validation", () => {
  it("exposes non-empty JSON schemas for all 12 tools via tools/list including nested expectedOutcome", async () => {
    const server = createMacosControlServer();
    const client = new Client({ name: "schema-test-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const serverVersion = client.getServerVersion();
      assert.equal(serverVersion?.version, "0.3.0");

      const { tools } = await client.listTools();
      assert.equal(tools.length, 12);

      const byName = new Map(tools.map((t) => [t.name, t]));
      const expectedProps: Record<string, { required?: string[]; props: string[] }> = {
        list_windows: { props: ["appName"] },
        capture_window: { required: ["windowId"], props: ["windowId"] },
        focus_app: { props: ["windowId", "appName", "bundleId", "inputMode"] },
        mouse_action: { required: ["action", "x", "y"], props: ["action", "windowId", "coordinateSpace", "x", "y", "endX", "endY", "button"] },
        keyboard_action: { required: ["action"], props: ["action", "windowId", "text", "paste", "key", "modifiers"] },
        observe_window: { required: ["windowId"], props: ["windowId", "maxDepth", "maxNodes", "maxPayloadBytes", "includeBounds"] },
        ax_action: { required: ["snapshotId", "elementId", "action"], props: ["snapshotId", "elementId", "action", "text", "coordinateFallback"] },
        cdp_session: { required: ["action"], props: ["action", "sessionId", "tabId", "url", "headless", "inputMode"] },
        cdp_navigate: { required: ["url"], props: ["sessionId", "tabId", "url", "expectedOutcome", "inputMode"] },
        cdp_observe: { props: ["sessionId", "tabId", "maxElements", "scope", "selector", "inputMode"] },
        cdp_screenshot: { props: ["sessionId", "tabId", "inputMode"] },
        cdp_action: { required: ["action"], props: ["sessionId", "tabId", "action", "selector", "text", "key", "expectedOutcome", "inputMode"] },
      };

      for (const [name, spec] of Object.entries(expectedProps)) {
        const tool = byName.get(name);
        assert.ok(tool, `Missing tool ${name}`);
        const schema = tool.inputSchema as {
          type?: string;
          properties?: Record<string, unknown>;
          required?: string[];
        };
        assert.equal(schema.type, "object", `${name} schema.type should be object`);
        const propKeys = Object.keys(schema.properties ?? {});
        assert.ok(propKeys.length > 0, `${name} properties should not be empty`);
        for (const p of spec.props) {
          assert.ok(propKeys.includes(p), `${name} missing property '${p}'`);
        }
        if (spec.required) {
          for (const r of spec.required) {
            assert.ok((schema.required ?? []).includes(r), `${name} missing required '${r}'`);
          }
        }
      }

      // Verify enums and nested expectedOutcome.condition on cdp_action and cdp_navigate
      for (const toolName of ["cdp_action", "cdp_navigate"]) {
        const schema = byName.get(toolName)!.inputSchema as unknown as {
          properties: {
            expectedOutcome: {
              properties: {
                mode: { enum: string[] };
                condition: { anyOf: Array<{ properties: { type: { const: string } } }> };
              };
              required: string[];
            };
          };
        };
        const eo = schema.properties.expectedOutcome;
        assert.deepEqual(eo.required, ["condition"]);
        assert.deepEqual(eo.properties.mode.enum, ["final_state", "state_transition"]);
        const condTypes = eo.properties.condition.anyOf.map((c) => c.properties.type.const);
        assert.deepEqual(condTypes, [
          "element_visible",
          "element_hidden",
          "text_equals",
          "value_equals",
          "url_matches",
          "element_count",
        ]);
      }
    } finally {
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
    }
  });

  it("enforces runtime cross-field refinements, security checks, and rejects malformed expectedOutcome via MCP callTool", async () => {
    const server = createMacosControlServer();
    const client = new Client({ name: "runtime-validation-client", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const cases: Array<{ name: string; args: Record<string, unknown>; expectedCode: string }> = [
        { name: "focus_app", args: {}, expectedCode: "INVALID_ARGS" },
        { name: "focus_app", args: { appName: "TextEdit" }, expectedCode: "FOREGROUND_PERMISSION_REQUIRED" },
        { name: "mouse_action", args: { action: "click", x: 10, y: 20 }, expectedCode: "INVALID_ARGS" },
        { name: "mouse_action", args: { action: "drag", windowId: 1, x: 10, y: 20 }, expectedCode: "INVALID_ARGS" },
        { name: "keyboard_action", args: { action: "type_text" }, expectedCode: "INVALID_ARGS" },
        { name: "keyboard_action", args: { action: "key_press" }, expectedCode: "INVALID_ARGS" },
        { name: "ax_action", args: { snapshotId: "s1", elementId: "e1", action: "set_value" }, expectedCode: "INVALID_ARGS" },
        { name: "cdp_action", args: { action: "text_input" }, expectedCode: "INVALID_ARGS" },
        { name: "cdp_action", args: { action: "key_press" }, expectedCode: "INVALID_ARGS" },
        { name: "cdp_action", args: { action: "drag_and_drop", x: 1, y: 2 }, expectedCode: "INVALID_ARGS" },
      ];

      for (const tc of cases) {
        const res = await client.callTool({ name: tc.name, arguments: tc.args });
        assert.equal(res.isError, true, `${tc.name} should return isError=true for ${JSON.stringify(tc.args)}`);
        const payload = JSON.parse((res.content as Array<{ text: string }>)[0].text);
        assert.equal(payload.executionStatus, "blocked");
        assert.equal(payload.verificationStatus, "not_run");
        assert.equal(payload.resultCode, tc.expectedCode);
      }

      // cdp_session cross-field refinement
      const sesRes = await client.callTool({ name: "cdp_session", arguments: { action: "select_tab" } });
      assert.equal(sesRes.isError, true);
      assert.match((sesRes.content as Array<{ text: string }>)[0].text, /INVALID_ARGS/);

      // Malformed expectedOutcome (missing condition wrapper) must be rejected, not silently discarded
      const badOutcomeRes = await client.callTool({
        name: "cdp_action",
        arguments: {
          action: "click",
          selector: "#btn",
          expectedOutcome: { type: "element_visible", selector: "#panel" },
        },
      });
      assert.equal(badOutcomeRes.isError, true);
      assert.match((badOutcomeRes.content as Array<{ text: string }>)[0].text, /condition/i);
    } finally {
      await ct.close().catch(() => {});
      await st.close().catch(() => {});
    }
  });
});
