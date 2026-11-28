import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AXActionInputSchema,
  CaptureWindowInputSchema,
  FocusAppInputSchema,
  KeyboardActionInputSchema,
  MouseActionInputSchema,
  ObserveWindowInputSchema,
} from "../src/schemas.js";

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
});
