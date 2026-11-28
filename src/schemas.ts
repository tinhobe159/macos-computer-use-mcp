import { z } from "zod";

export const InputModeSchema = z
  .enum(["background_strict", "background_compatible", "foreground"])
  .optional()
  .describe(
    "Requested input mode. Server enforces trusted MACOS_CONTROL_INPUT_MODE; agents cannot elevate to 'foreground' via arguments."
  );

export const ListWindowsInputSchema = z.object({
  appName: z.string().min(1).optional().describe("Optional case-insensitive filter by app name"),
});

export const CaptureWindowInputSchema = z.object({
  windowId: z.number().int().positive().describe("Target windowId from list_windows"),
});

export const FocusAppInputBaseSchema = z.object({
  windowId: z.number().int().positive().optional().describe("Window ID whose owning app should be focused"),
  appName: z.string().min(1).optional().describe("Application name (e.g. 'TextEdit', 'Simulator')"),
  bundleId: z.string().min(1).optional().describe("Application bundle identifier (e.g. 'com.apple.TextEdit')"),
  inputMode: InputModeSchema,
});

export const FocusAppInputSchema = FocusAppInputBaseSchema.refine(
  (val) => val.windowId !== undefined || val.appName !== undefined || val.bundleId !== undefined,
  { message: "Provide at least one of windowId, appName, or bundleId." }
);

export const MouseActionInputBaseSchema = z.object({
  action: z.enum(["click", "double_click", "move", "drag", "scroll"]),
  windowId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Target windowId. Required when coordinateSpace is 'window' or 'image_pixels'."),
  coordinateSpace: z
    .enum(["window", "image_pixels", "screen"])
    .default("window")
    .describe(
      "'window' uses window-relative macOS points; 'image_pixels' accepts raw PNG pixel coordinates from capture_window (server divides by scaleFactor); 'screen' uses absolute display points."
    ),
  x: z.number().describe("X coordinate (macOS points for 'window'/'screen', or Retina PNG pixels for 'image_pixels')"),
  y: z.number().describe("Y coordinate (macOS points for 'window'/'screen', or Retina PNG pixels for 'image_pixels')"),
  endX: z.number().optional().describe("Target X coordinate for 'drag'"),
  endY: z.number().optional().describe("Target Y coordinate for 'drag'"),
  button: z.enum(["left", "right", "center"]).default("left"),
  deltaX: z.number().int().default(0).describe("Horizontal scroll delta in pixels for 'scroll'"),
  deltaY: z.number().int().default(0).describe("Vertical scroll delta in pixels for 'scroll'"),
  inputMode: InputModeSchema,
});

export const MouseActionInputSchema = MouseActionInputBaseSchema.superRefine((val, ctx) => {
  if ((val.coordinateSpace === "window" || val.coordinateSpace === "image_pixels") && val.windowId === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["windowId"],
      message: `windowId is required when coordinateSpace is '${val.coordinateSpace}'.`,
    });
  }
  if (val.action === "drag" && (val.endX === undefined || val.endY === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endX"],
      message: "endX and endY are required when action is 'drag'.",
    });
  }
});

export const KeyboardActionInputBaseSchema = z.object({
  action: z.enum(["type_text", "paste_text", "key_press"]),
  windowId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Target windowId. When provided, auto-focuses the window's app before sending keyboard input."),
  text: z
    .string()
    .min(1)
    .optional()
    .describe("Text to input when action='paste_text' (recommended for Vietnamese/emoji/long text) or action='type_text'"),
  paste: z
    .boolean()
    .optional()
    .describe("When action='type_text', set true to inject text via NSPasteboard + Cmd+V instead of key-by-key events."),
  pasteDelayMs: z
    .number()
    .int()
    .min(50)
    .max(2000)
    .optional()
    .describe("Delay in ms before restoring clipboard after paste_text (default 250ms, range 50-2000)."),
  key: z
    .string()
    .min(1)
    .optional()
    .describe("Key name for action='key_press' (e.g. 'return', 'escape', 'tab', 'space', 'a', 'up')"),
  modifiers: z
    .array(z.enum(["cmd", "command", "shift", "alt", "option", "ctrl", "control"]))
    .default([])
    .describe("Optional modifier keys for action='key_press'"),
  inputMode: InputModeSchema,
});

export const KeyboardActionInputSchema = KeyboardActionInputBaseSchema.superRefine((val, ctx) => {
  if ((val.action === "type_text" || val.action === "paste_text") && !val.text) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["text"],
      message: `text is required when action is '${val.action}'.`,
    });
  }
  if (val.action === "key_press" && !val.key) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["key"],
      message: "key is required when action is 'key_press'.",
    });
  }
});

export const ObserveWindowInputSchema = z.object({
  windowId: z.number().int().positive().describe("Target windowId from list_windows"),
  maxDepth: z.number().int().min(1).max(15).default(6).describe("Maximum AX tree depth to traverse (default 6)"),
  maxNodes: z.number().int().min(1).max(500).default(150).describe("Maximum AX nodes to return (default 150)"),
  maxPayloadBytes: z
    .number()
    .int()
    .min(4096)
    .max(262144)
    .default(65536)
    .describe("Maximum serialized JSON payload size in bytes (default 65536)"),
  includeBounds: z.boolean().default(true).describe("Include element screen bounds (default true)"),
});

export const AXActionInputBaseSchema = z.object({
  snapshotId: z.string().min(1).describe("snapshotId returned by observe_window"),
  elementId: z.string().min(1).describe("elementId from the observe_window snapshot (e.g. 'el_3')"),
  action: z
    .enum(["press", "focus", "set_value", "increment", "decrement", "show_menu", "confirm", "cancel"])
    .describe("Semantic AX action to perform on the element"),
  text: z.string().optional().describe("Text value to set when action='set_value'"),
  coordinateFallback: z
    .boolean()
    .default(false)
    .describe(
      "Fall back to coordinate click/input if AX native action is unsupported (default false; forbidden in background_strict mode). Never retries an already-sent action."
    ),
  inputMode: InputModeSchema,
});

export const AXActionInputSchema = AXActionInputBaseSchema.superRefine((val, ctx) => {
  if (val.action === "set_value" && val.text === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["text"],
      message: "text is required when action is 'set_value'.",
    });
  }
});

export const CdpSessionInputBaseSchema = z.object({
  action: z.enum(["start", "close", "status", "list_tabs", "new_tab", "select_tab", "close_tab"]),
  sessionId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  headless: z.boolean().optional().default(true),
  inputMode: InputModeSchema,
});

export const CdpSessionInputSchema = CdpSessionInputBaseSchema.superRefine((val, ctx) => {
  if ((val.action === "select_tab" || val.action === "close_tab") && !val.tabId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["tabId"],
      message: `tabId is required when action is '${val.action}'.`,
    });
  }
});

export const ExpectedOutcomeConditionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("element_visible"),
    selector: z.string().min(1),
  }),
  z.object({
    type: z.literal("element_hidden"),
    selector: z.string().min(1),
  }),
  z.object({
    type: z.literal("text_equals"),
    selector: z.string().min(1),
    text: z.string(),
  }),
  z.object({
    type: z.literal("value_equals"),
    selector: z.string().min(1),
    value: z.string(),
  }),
  z.object({
    type: z.literal("url_matches"),
    pattern: z.string().min(1).max(500),
    matchMode: z.enum(["exact", "contains"]).default("contains"),
  }),
  z.object({
    type: z.literal("element_count"),
    selector: z.string().min(1),
    count: z.number().int().min(0),
  }),
]);

export const ExpectedOutcomeSchema = z.object({
  mode: z.enum(["final_state", "state_transition"]).default("final_state"),
  timeoutMs: z.number().int().min(100).max(10_000).default(2_000),
  pollIntervalMs: z.number().int().min(25).max(1_000).default(50),
  condition: ExpectedOutcomeConditionSchema,
});

export type ExpectedOutcomeCondition = z.infer<typeof ExpectedOutcomeConditionSchema>;
export type ExpectedOutcome = z.infer<typeof ExpectedOutcomeSchema>;

export const CdpNavigateInputSchema = z.object({
  sessionId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
  url: z.string().min(1),
  expectedOutcome: ExpectedOutcomeSchema.optional(),
  inputMode: InputModeSchema,
});

export const CdpObserveScopeSchema = z
  .enum(["auto", "page", "active_surface", "selector"])
  .default("auto")
  .describe(
    "Observation scope: 'auto' (default, context-prioritized), 'page' (full page in DOM order), 'active_surface' (detected active dialog/overlay/popover), or 'selector' (subtree of a unique CSS selector)."
  );

export const CdpObserveInputBaseSchema = z.object({
  sessionId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
  maxElements: z.number().int().min(1).max(300).default(100),
  scope: CdpObserveScopeSchema,
  selector: z
    .string()
    .min(1)
    .optional()
    .describe("Unique CSS selector for scope='selector'. Rejected if missing, invalid, or ambiguous."),
  inputMode: InputModeSchema,
});

export const CdpObserveInputSchema = CdpObserveInputBaseSchema.superRefine((val, ctx) => {
  if (val.scope === "selector" && !val.selector) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["selector"],
      message: "selector is required when scope is 'selector'.",
    });
  }
  if (val.selector && val.scope !== "selector") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["scope"],
      message: "scope must be 'selector' when selector is provided.",
    });
  }
});

export const CdpScreenshotInputSchema = z.object({
  sessionId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
  inputMode: InputModeSchema,
});

export const CdpActionInputBaseSchema = z.object({
  sessionId: z.string().min(1).optional(),
  tabId: z.string().min(1).optional(),
  action: z.enum(["click", "double_click", "text_input", "key_press", "scroll", "drag_and_drop"]),
  x: z.number().optional(),
  y: z.number().optional(),
  endX: z.number().optional(),
  endY: z.number().optional(),
  selector: z.string().min(1).optional(),
  text: z.string().optional(),
  key: z.string().min(1).optional(),
  modifiers: z.array(z.enum(["cmd", "command", "meta", "shift", "alt", "option", "ctrl", "control"])).default([]),
  deltaX: z.number().default(0),
  deltaY: z.number().default(120),
  expectedOutcome: ExpectedOutcomeSchema.optional(),
  inputMode: InputModeSchema,
});

export const CdpActionInputSchema = CdpActionInputBaseSchema.superRefine((val, ctx) => {
  if (val.action === "text_input" && val.text === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["text"],
      message: "text is required when action is 'text_input'.",
    });
  }
  if (val.action === "key_press" && !val.key) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["key"],
      message: "key is required when action is 'key_press'.",
    });
  }
  if (val.action === "drag_and_drop" && (val.endX === undefined || val.endY === undefined)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["endX"],
      message: "endX and endY are required when action is 'drag_and_drop'.",
    });
  }
});

export type ListWindowsInput = z.infer<typeof ListWindowsInputSchema>;
export type CaptureWindowInput = z.infer<typeof CaptureWindowInputSchema>;
export type FocusAppInput = z.infer<typeof FocusAppInputSchema>;
export type MouseActionInput = z.infer<typeof MouseActionInputSchema>;
export type KeyboardActionInput = z.infer<typeof KeyboardActionInputSchema>;
export type ObserveWindowInput = z.infer<typeof ObserveWindowInputSchema>;
export type AXActionInput = z.infer<typeof AXActionInputSchema>;
export type CdpObserveScope = z.infer<typeof CdpObserveScopeSchema>;
export type CdpObserveInput = z.infer<typeof CdpObserveInputSchema>;
