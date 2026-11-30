import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  AXActionInputBaseSchema,
  AXActionInputSchema,
  CaptureWindowInputSchema,
  CdpActionInputBaseSchema,
  CdpActionInputSchema,
  CdpNavigateInputSchema,
  CdpObserveInputBaseSchema,
  CdpObserveInputSchema,
  CdpScreenshotInputSchema,
  CdpSessionInputBaseSchema,
  CdpSessionInputSchema,
  FocusAppInputBaseSchema,
  FocusAppInputSchema,
  KeyboardActionInputBaseSchema,
  KeyboardActionInputSchema,
  ListWindowsInputSchema,
  MouseActionInputBaseSchema,
  MouseActionInputSchema,
  ObserveWindowInputSchema,
} from "./schemas.js";
import { CdpManager } from "./cdp.js";
import {
  NativeBridgeError,
  type NativeAXActionResult,
  type NativeAXElement,
  type NativeCaptureResult,
  type NativeFocusResult,
  type NativeKeyboardResult,
  type NativeMouseResult,
  type NativeObserveResult,
  type NativeWindowInfo,
  runNativeBridge,
} from "./native-bridge.js";
import {
  type ExecutionPhase,
  buildActionErrorReceipt,
  buildActionReceipt,
  redactSensitiveText,
} from "./receipt.js";
import {
  checkAppAccess,
  checkInputPolicy,
  isBlockedApp,
  parseAllowlist,
  resolveTrustedInputMode,
} from "./security.js";

function enforceInputPolicy(options: {
  requiresForeground?: boolean;
  requestedMode?: string;
  coordinateFallback?: boolean;
  unsupportedInBackground?: boolean;
}) {
  const trustedMode = resolveTrustedInputMode();
  const check = checkInputPolicy({
    trustedMode,
    requiresForeground: options.requiresForeground,
    requestedMode: options.requestedMode,
    coordinateFallback: options.coordinateFallback,
  });
  if (!check.allowed) {
    // For mouse_action / keyboard_action in background_strict, surface BACKGROUND_INPUT_UNSUPPORTED
    // unless the caller explicitly tried to elevate to foreground.
    const code =
      options.unsupportedInBackground &&
      trustedMode === "background_strict" &&
      options.requestedMode !== "foreground" &&
      !options.coordinateFallback
        ? "BACKGROUND_INPUT_UNSUPPORTED"
        : (check.code ?? "BACKGROUND_INPUT_UNSUPPORTED");
    throw new NativeBridgeError(code, check.reason ?? "Action is not permitted in current input mode.");
  }
  return trustedMode;
}

function requireAllowlist(): string[] {
  const allowlist = parseAllowlist();
  if (allowlist.length === 0) {
    throw new NativeBridgeError(
      "ALLOWLIST_EMPTY",
      "MACOS_CONTROL_ALLOWLIST is empty or not set. Configure comma-separated allowed app names or bundle IDs."
    );
  }
  return allowlist;
}

function formatToolError(err: unknown) {
  if (err instanceof NativeBridgeError) {
    return {
      isError: true as const,
      content: [{ type: "text" as const, text: `[${err.code}] ${redactSensitiveText(err.message)}` }],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: redactSensitiveText(message) }],
  };
}

async function listVisibleWindows(): Promise<Array<NativeWindowInfo & { allowlisted: boolean }>> {
  const allowlist = parseAllowlist();
  const res = await runNativeBridge<{ ok: true; windows: NativeWindowInfo[] }>(["windows"]);
  return res.windows
    .filter((win) => !isBlockedApp(win.appName, win.bundleId))
    .map((win) => ({
      ...win,
      allowlisted: checkAppAccess(win.appName, win.bundleId, allowlist).allowed,
    }));
}

function extractExpectedOutcomeSecrets(expectedOutcome?: {
  condition?: { type?: string; text?: string; value?: string; pattern?: string };
}): string[] {
  const cond = expectedOutcome?.condition;
  if (!cond) return [];
  const out: string[] = [];
  if (typeof cond.text === "string" && cond.text.length > 0) out.push(cond.text);
  if (typeof cond.value === "string" && cond.value.length > 0) out.push(cond.value);
  if (typeof cond.pattern === "string" && cond.pattern.length > 0) out.push(cond.pattern);
  return out;
}

export function createMacosControlServer(options: { cdpManager?: CdpManager } = {}): McpServer {
  const server = new McpServer({
    name: "macos-computer-use-mcp",
    version: "0.3.0",
  });
  const cdpManager = options.cdpManager ?? new CdpManager();

  // Serialize desktop-mutating actions (focus, mouse, keyboard, clipboard, ax_action)
  // so concurrent tool calls cannot interleave input or corrupt clipboard state.
  let inputQueue: Promise<void> = Promise.resolve();
  function withInputLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = inputQueue.then(fn, fn);
    inputQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  interface StoredElement {
    axPath: number[];
    role: string;
    label: string;
  }
  interface StoredSnapshot {
    snapshotId: string;
    windowId: number;
    createdAt: number;
    elements: Map<string, StoredElement>;
  }
  const MAX_SNAPSHOTS = 20;
  const SNAPSHOT_TTL_MS = 60_000;
  let snapshotCounter = 0;
  const snapshots = new Map<string, StoredSnapshot>();
  const latestSnapshotByWindow = new Map<number, string>();

  function pruneSnapshots(now: number): void {
    for (const [id, snap] of snapshots) {
      if (now - snap.createdAt > SNAPSHOT_TTL_MS) {
        snapshots.delete(id);
        if (latestSnapshotByWindow.get(snap.windowId) === id) {
          latestSnapshotByWindow.delete(snap.windowId);
        }
      }
    }
    while (snapshots.size > MAX_SNAPSHOTS) {
      const oldestKey = snapshots.keys().next().value;
      if (!oldestKey) break;
      const old = snapshots.get(oldestKey);
      snapshots.delete(oldestKey);
      if (old && latestSnapshotByWindow.get(old.windowId) === oldestKey) {
        latestSnapshotByWindow.delete(old.windowId);
      }
    }
  }

  server.registerTool(
    "list_windows",
    {
      description:
        "List all visible macOS windows (sensitive apps are always excluded). Interacting with or capturing a window still requires the app to be in MACOS_CONTROL_ALLOWLIST.",
      inputSchema: ListWindowsInputSchema,
    },
    async (args) => {
      try {
        let windows = await listVisibleWindows();
        if (args.appName) {
          const filter = args.appName.trim().toLowerCase();
          windows = windows.filter((w) => w.appName.toLowerCase().includes(filter));
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ windows }, null, 2) }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "capture_window",
    {
      description:
        "Capture a PNG screenshot of a specific allowlisted window by windowId in-memory via ScreenCaptureKit.",
      inputSchema: CaptureWindowInputSchema,
    },
    async (args) => {
      try {
        requireAllowlist();
        const result = await runNativeBridge<NativeCaptureResult>([
          "capture",
          "--window-id",
          String(args.windowId),
        ]);
        return {
          content: [
            {
              type: "image",
              data: result.dataBase64,
              mimeType: result.mimeType,
            },
            {
              type: "text",
              text: JSON.stringify(
                {
                  windowId: result.windowId,
                  appName: result.appName,
                  bundleId: result.bundleId,
                  title: result.title,
                  bounds: result.bounds,
                  scaleFactor: result.scaleFactor,
                  imageWidth: result.imageWidth,
                  imageHeight: result.imageHeight,
                  coordinateUnit: result.coordinateUnit,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "focus_app",
    {
      description:
        "[Foreground-only: blocked in background_strict] Bring an allowlisted target application to the foreground. Requires trusted MACOS_CONTROL_INPUT_MODE=foreground. Returns a unified action receipt (executionStatus, verificationStatus, resultCode, evidence).",
      inputSchema: FocusAppInputBaseSchema,
    },
    async (rawArgs) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const target = {
        ...(rawArgs.windowId !== undefined ? { windowId: rawArgs.windowId } : {}),
        ...(rawArgs.appName !== undefined ? { appName: rawArgs.appName } : {}),
        ...(rawArgs.bundleId !== undefined ? { bundleId: rawArgs.bundleId } : {}),
      };
      try {
        const parsed = FocusAppInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        enforceInputPolicy({ requiresForeground: true, requestedMode: args.inputMode });
        const allowlist = requireAllowlist();
        const bridgeArgs = ["focus"];

        if (args.windowId !== undefined) {
          bridgeArgs.push("--window-id", String(args.windowId));
        } else if (args.bundleId !== undefined) {
          const access = checkAppAccess(args.appName ?? args.bundleId, args.bundleId, allowlist);
          if (!access.allowed) {
            throw new NativeBridgeError(access.code ?? "ACCESS_DENIED", access.reason ?? "Access denied");
          }
          bridgeArgs.push("--bundle-id", args.bundleId);
        } else if (args.appName !== undefined) {
          const access = checkAppAccess(args.appName, undefined, allowlist);
          if (!access.allowed) {
            throw new NativeBridgeError(access.code ?? "ACCESS_DENIED", access.reason ?? "Access denied");
          }
          bridgeArgs.push("--app-name", args.appName);
        }

        executionPhase = "in_flight";
        const result = await withInputLock(() => runNativeBridge<NativeFocusResult>(bridgeArgs));
        const receipt = buildActionReceipt({
          backend: "foreground",
          action: "focus_app",
          target: { ...target, appName: result.appName, bundleId: result.bundleId },
          startedAtMs,
          executionStatus: "dispatched",
          verificationStatus: result.activated ? "passed" : "failed",
          resultCode: result.activated ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED",
          evidence: {
            method: "nsrunningapplication_activate",
            activeApp: result.appName,
          },
          legacyPayload: result,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
        };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "foreground",
          action: "focus_app",
          target,
          startedAtMs,
          error: err,
          phase: executionPhase,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    "mouse_action",
    {
      description:
        "[Foreground-only: blocked in background_strict; use ax_action or cdp_action for background] Perform a global HID mouse action (click, double_click, move, drag, scroll). Requires trusted MACOS_CONTROL_INPUT_MODE=foreground. Returns a unified action receipt (verificationStatus='not_run' because HID mouse events have no read-back).",
      inputSchema: MouseActionInputBaseSchema,
    },
    async (rawArgs) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const target = {
        ...(rawArgs.windowId !== undefined ? { windowId: rawArgs.windowId } : {}),
        x: rawArgs.x,
        y: rawArgs.y,
      };
      try {
        const parsed = MouseActionInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        enforceInputPolicy({
          requiresForeground: true,
          requestedMode: args.inputMode,
          unsupportedInBackground: true,
        });
        requireAllowlist();
        const bridgeArgs = [
          "mouse",
          "--action",
          args.action,
          "--x",
          String(args.x),
          "--y",
          String(args.y),
          "--coord-space",
          args.coordinateSpace,
          "--button",
          args.button,
        ];

        if (args.windowId !== undefined) {
          bridgeArgs.push("--window-id", String(args.windowId));
        }
        if (args.action === "drag" && args.endX !== undefined && args.endY !== undefined) {
          bridgeArgs.push("--end-x", String(args.endX), "--end-y", String(args.endY));
        }
        if (args.action === "scroll") {
          bridgeArgs.push("--delta-x", String(args.deltaX), "--delta-y", String(args.deltaY));
        }

        executionPhase = "in_flight";
        const result = await withInputLock(() => runNativeBridge<NativeMouseResult>(bridgeArgs));
        const receipt = buildActionReceipt({
          backend: "foreground",
          action: args.action,
          target,
          startedAtMs,
          executionStatus: "dispatched",
          verificationStatus: "not_run",
          resultCode: "ACTION_DISPATCHED_UNVERIFIED",
          evidence: {
            method: "cgevent_mouse",
            activeApp: result.activeApp,
          },
          legacyPayload: result,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
        };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "foreground",
          action: rawArgs.action,
          target,
          startedAtMs,
          error: err,
          phase: executionPhase,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    "keyboard_action",
    {
      description:
        "[Foreground-only: blocked in background_strict; use ax_action(set_value) or cdp_action(text_input/key_press) for background] Perform a foreground keyboard action (paste_text, type_text, or key_press). Requires trusted MACOS_CONTROL_INPUT_MODE=foreground. Returns a unified action receipt with redacted evidence.",
      inputSchema: KeyboardActionInputBaseSchema,
    },
    async (rawArgs) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const target = {
        ...(rawArgs.windowId !== undefined ? { windowId: rawArgs.windowId } : {}),
      };
      const extraSecrets = rawArgs.text ? [rawArgs.text] : [];
      try {
        const parsed = KeyboardActionInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        const effectiveAction =
          args.action === "type_text" && args.paste ? "paste_text" : args.action;
        enforceInputPolicy({
          requiresForeground: true,
          requestedMode: args.inputMode,
          unsupportedInBackground: true,
        });
        requireAllowlist();
        const bridgeArgs = ["keyboard", "--action", effectiveAction];

        if (args.windowId !== undefined) {
          bridgeArgs.push("--window-id", String(args.windowId));
        }
        if ((effectiveAction === "type_text" || effectiveAction === "paste_text") && args.text !== undefined) {
          bridgeArgs.push("--text", args.text);
        }
        if (effectiveAction === "paste_text" && args.pasteDelayMs !== undefined) {
          bridgeArgs.push("--paste-delay-ms", String(args.pasteDelayMs));
        }
        if (effectiveAction === "key_press" && args.key !== undefined) {
          bridgeArgs.push("--key", args.key);
          if (args.modifiers.length > 0) {
            bridgeArgs.push("--modifiers", args.modifiers.join(","));
          }
        }

        executionPhase = "in_flight";
        const result = await withInputLock(() => runNativeBridge<NativeKeyboardResult>(bridgeArgs));
        const receipt = buildActionReceipt({
          backend: "foreground",
          action: effectiveAction,
          target,
          startedAtMs,
          executionStatus: "dispatched",
          verificationStatus: result.verified ? "passed" : "inconclusive",
          resultCode: result.verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED",
          evidence: {
            method: result.method,
            activeApp: result.activeApp,
          },
          extraSecrets,
          legacyPayload: result,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
        };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "foreground",
          action: rawArgs.action === "type_text" && rawArgs.paste ? "paste_text" : rawArgs.action,
          target,
          startedAtMs,
          error: err,
          phase: executionPhase,
          extraSecrets,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    "observe_window",
    {
      description:
        "Inspect the native macOS Accessibility (AXUIElement) tree of an allowlisted window. Returns snapshotId, UI state, and bounded elements (elementId, role, label, value, bounds, actions) for semantic interaction via ax_action.",
      inputSchema: ObserveWindowInputSchema,
    },
    async (args, extra) => {
      try {
        requireAllowlist();
        const result = await runNativeBridge<NativeObserveResult>(
          [
            "observe",
            "--window-id",
            String(args.windowId),
            "--max-depth",
            String(args.maxDepth),
            "--max-nodes",
            String(args.maxNodes),
            "--include-bounds",
            String(args.includeBounds),
          ],
          { signal: extra?.signal, timeoutMs: 15_000 }
        );

        const now = Date.now();
        pruneSnapshots(now);
        snapshotCounter += 1;
        const snapshotId = `snap_${snapshotCounter}_${now}`;

        const toPublicElement = (el: NativeAXElement) => ({
          elementId: el.elementId,
          parentId: el.parentId ?? undefined,
          depth: el.depth,
          role: el.role,
          ...(el.subrole ? { subrole: el.subrole } : {}),
          label: el.label,
          ...(el.value !== null && el.value !== undefined ? { value: el.value } : {}),
          enabled: el.enabled,
          focused: el.focused,
          ...(el.bounds ? { bounds: el.bounds } : {}),
          actions: el.actions,
        });

        let publicElements = result.elements.map(toPublicElement);
        let truncated = result.truncated;
        let truncationReason = result.truncationReason ?? null;

        const buildPayload = (elems: typeof publicElements, isTruncated: boolean, reason: string | null) => ({
          snapshotId,
          windowId: result.windowId,
          appName: result.appName,
          bundleId: result.bundleId,
          title: result.title,
          bounds: result.bounds,
          isFocused: result.isFocused,
          totalNodesReturned: elems.length,
          truncated: isTruncated,
          truncationReason: reason,
          elements: elems,
        });

        let serialized = JSON.stringify(buildPayload(publicElements, truncated, truncationReason), null, 2);
        if (Buffer.byteLength(serialized, "utf8") > args.maxPayloadBytes && publicElements.length > 1) {
          truncated = true;
          truncationReason = "max_payload_bytes";
          let lo = 1;
          let hi = publicElements.length;
          let best = 1;
          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const candidate = JSON.stringify(buildPayload(publicElements.slice(0, mid), true, truncationReason), null, 2);
            if (Buffer.byteLength(candidate, "utf8") <= args.maxPayloadBytes) {
              best = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          publicElements = publicElements.slice(0, best);
          serialized = JSON.stringify(buildPayload(publicElements, truncated, truncationReason), null, 2);
        }

        const storedMap = new Map<string, StoredElement>();
        for (const el of result.elements.slice(0, publicElements.length)) {
          storedMap.set(el.elementId, {
            axPath: el.axPath,
            role: el.role,
            label: el.label,
          });
        }
        snapshots.set(snapshotId, {
          snapshotId,
          windowId: result.windowId,
          createdAt: now,
          elements: storedMap,
        });
        latestSnapshotByWindow.set(result.windowId, snapshotId);

        return {
          content: [{ type: "text", text: serialized }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "ax_action",
    {
      description:
        "[Background-safe for press, set_value, increment, decrement, confirm, cancel; focus, show_menu, and coordinateFallback are blocked in background_strict] Perform a semantic Accessibility action on an elementId from observe_window with stale-snapshot protection, read-back verification, and unified action receipt.",
      inputSchema: AXActionInputBaseSchema,
    },
    async (rawArgs, extra) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const snap = snapshots.get(rawArgs.snapshotId);
      const storedTarget = snap?.elements.get(rawArgs.elementId);
      let receiptTarget = {
        snapshotId: rawArgs.snapshotId,
        elementId: rawArgs.elementId,
        ...(snap ? { windowId: snap.windowId } : {}),
        ...(storedTarget ? { role: storedTarget.role, label: storedTarget.label } : {}),
      };
      const extraSecrets = rawArgs.text ? [rawArgs.text] : [];
      try {
        const parsed = AXActionInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        const trustedMode = enforceInputPolicy({
          requiresForeground: false,
          requestedMode: args.inputMode,
          coordinateFallback: args.coordinateFallback,
        });
        requireAllowlist();
        const now = Date.now();
        pruneSnapshots(now);

        if (!snap) {
          throw new NativeBridgeError(
            "STALE_SNAPSHOT",
            `Snapshot '${args.snapshotId}' was not found or has expired. Call observe_window again.`
          );
        }
        if (latestSnapshotByWindow.get(snap.windowId) !== args.snapshotId) {
          throw new NativeBridgeError(
            "STALE_SNAPSHOT",
            `Snapshot '${args.snapshotId}' is superseded by a newer snapshot for window ${snap.windowId}. Use the latest snapshotId.`
          );
        }
        if (!storedTarget) {
          throw new NativeBridgeError(
            "ELEMENT_NOT_FOUND",
            `Element '${args.elementId}' does not exist in snapshot '${args.snapshotId}'.`
          );
        }

        const bridgeArgs = [
          "ax-action",
          "--window-id",
          String(snap.windowId),
          "--action",
          args.action,
          "--ax-path",
          storedTarget.axPath.join(","),
          "--expected-role",
          storedTarget.role,
          "--coord-fallback",
          String(trustedMode === "foreground" ? args.coordinateFallback : false),
        ];
        if (storedTarget.label) {
          bridgeArgs.push("--expected-label", storedTarget.label);
        }
        if (args.action === "set_value" && args.text !== undefined) {
          bridgeArgs.push("--text", args.text);
        }

        executionPhase = "in_flight";
        const result = await withInputLock(() =>
          runNativeBridge<NativeAXActionResult>(bridgeArgs, {
            signal: extra?.signal,
            timeoutMs: 15_000,
          })
        );

        const resultCode =
          result.resultCode ?? (result.verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED");
        const executionStatus =
          resultCode === "USER_INTERFERENCE_DETECTED"
            ? "blocked"
            : result.status === "failed"
              ? "failed"
              : "dispatched";
        const verificationStatus =
          executionStatus === "blocked"
            ? "not_run"
            : resultCode === "VERIFIED_SUCCESS" || result.status === "verified"
              ? "passed"
              : result.status === "failed"
                ? "failed"
                : "inconclusive";

        const receipt = buildActionReceipt({
          backend: "ax",
          action: args.action,
          target: receiptTarget,
          startedAtMs,
          executionStatus,
          verificationStatus,
          resultCode,
          evidence: {
            method: result.method,
            valueMatched: result.verified,
          },
          extraSecrets,
          legacyPayload: result,
        });

        return {
          content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }],
        };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "ax",
          action: rawArgs.action,
          target: receiptTarget,
          startedAtMs,
          error: err,
          phase: executionPhase,
          extraSecrets,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    "cdp_session",
    {
      description:
        "[Background-safe] Manage an isolated background Chrome CDP session (temp profile, localhost ephemeral port, headless=true default; headless=false requires MACOS_CONTROL_CDP_ALLOW_HEADFUL=1).",
      inputSchema: CdpSessionInputBaseSchema,
    },
    async (rawArgs) => {
      try {
        const parsed = CdpSessionInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        const trustedMode = enforceInputPolicy({ requiresForeground: false, requestedMode: args.inputMode });
        let data: unknown;
        switch (args.action) {
          case "start": {
            const allowHeadful = ["1", "true"].includes(
              (process.env.MACOS_CONTROL_CDP_ALLOW_HEADFUL ?? "").trim().toLowerCase()
            );
            if (trustedMode === "background_strict" && args.headless === false && !allowHeadful) {
              throw new NativeBridgeError(
                "FOREGROUND_PERMISSION_REQUIRED",
                "headless=false is forbidden in 'background_strict' mode unless MACOS_CONTROL_CDP_ALLOW_HEADFUL=1 is set."
              );
            }
            data = await cdpManager.startSession({ url: args.url, headless: args.headless, trustedMode });
            break;
          }
          case "close":
            data = await cdpManager.closeSession(args.sessionId);
            break;
          case "status":
            data = await cdpManager.getStatus(args.sessionId);
            break;
          case "list_tabs":
            data = { tabs: await cdpManager.listTabs(args.sessionId) };
            break;
          case "new_tab":
            data = await cdpManager.newTab({ sessionId: args.sessionId, url: args.url });
            break;
          case "select_tab":
            data = await cdpManager.selectTab({ sessionId: args.sessionId, tabId: args.tabId! });
            break;
          case "close_tab":
            data = await cdpManager.closeTab({ sessionId: args.sessionId, tabId: args.tabId! });
            break;
        }
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "cdp_navigate",
    {
      description:
        "[Background-safe] Navigate a managed CDP tab to http/https/about URLs (file:// disabled by default unless MACOS_CONTROL_CDP_ALLOW_FILE_URLS=1) without activating or bringing it to front. Supports optional expectedOutcome verification and returns a unified action receipt.",
      inputSchema: CdpNavigateInputSchema,
    },
    async (args) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const target = {
        ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
        ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
        url: args.url,
      };
      const extraSecrets = extractExpectedOutcomeSecrets(args.expectedOutcome);
      try {
        enforceInputPolicy({ requiresForeground: false, requestedMode: args.inputMode });
        executionPhase = "in_flight";
        const result = await cdpManager.navigate({
          sessionId: args.sessionId,
          tabId: args.tabId,
          url: args.url,
          expectedOutcome: args.expectedOutcome,
        });
        const receipt = buildActionReceipt({
          backend: "cdp",
          action: "navigate",
          target: { ...target, sessionId: result.sessionId, tabId: result.tabId },
          startedAtMs,
          executionStatus: "dispatched",
          verificationStatus: result.verificationStatus ?? (result.verified ? "passed" : "inconclusive"),
          resultCode: result.resultCode,
          evidence: {
            method: "cdp_page_navigate",
            url: result.url,
            title: result.title,
            ...(result.expectedOutcome ? { expectedOutcome: result.expectedOutcome } : {}),
          },
          extraSecrets,
          legacyPayload: result,
        });
        return { content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }] };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "cdp",
          action: "navigate",
          target,
          startedAtMs,
          error: err,
          phase: executionPhase,
          extraSecrets,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    "cdp_observe",
    {
      description:
        "[Background-safe] Context-aware semantic DOM observation in a managed CDP tab. Detects active surfaces (dialogs, drawers, expanded comboboxes/menus/popovers), prioritizes focused/overlay/dialog/invalid elements, enriches semantic states and table-row/form/dialog context, reports visible UI feedback, and enforces scope ('auto', 'page', 'active_surface', 'selector') with bounded coverage.",
      inputSchema: CdpObserveInputBaseSchema,
    },
    async (rawArgs) => {
      try {
        const parsed = CdpObserveInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        enforceInputPolicy({ requiresForeground: false, requestedMode: args.inputMode });
        const result = await cdpManager.observe({
          sessionId: args.sessionId,
          tabId: args.tabId,
          maxElements: args.maxElements,
          scope: args.scope,
          selector: args.selector,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "cdp_screenshot",
    {
      description: "[Background-safe] Capture a PNG screenshot of a managed CDP tab via Page.captureScreenshot (works even when headless or occluded).",
      inputSchema: CdpScreenshotInputSchema,
    },
    async (args) => {
      try {
        enforceInputPolicy({ requiresForeground: false, requestedMode: args.inputMode });
        const result = await cdpManager.screenshot({ sessionId: args.sessionId, tabId: args.tabId });
        return {
          content: [
            { type: "image", data: result.dataBase64, mimeType: result.mimeType },
            { type: "text", text: JSON.stringify({ ok: true, sessionId: result.sessionId, tabId: result.tabId }, null, 2) },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    }
  );

  server.registerTool(
    "cdp_action",
    {
      description:
        "[Background-safe] Perform background CDP input (click, double_click, text_input, key_press, scroll, drag_and_drop) on a managed Chrome tab without moving the OS mouse or stealing focus. Supports optional expectedOutcome verification and returns a unified action receipt; never falls back to global HID.",
      inputSchema: CdpActionInputBaseSchema,
    },
    async (rawArgs) => {
      const startedAtMs = Date.now();
      let executionPhase: ExecutionPhase = "pre_dispatch";
      const target = {
        ...(rawArgs.sessionId !== undefined ? { sessionId: rawArgs.sessionId } : {}),
        ...(rawArgs.tabId !== undefined ? { tabId: rawArgs.tabId } : {}),
        ...(rawArgs.selector !== undefined ? { selector: rawArgs.selector } : {}),
        ...(rawArgs.x !== undefined ? { x: rawArgs.x } : {}),
        ...(rawArgs.y !== undefined ? { y: rawArgs.y } : {}),
      };
      const extraSecrets = [
        ...(rawArgs.text ? [rawArgs.text] : []),
        ...extractExpectedOutcomeSecrets(rawArgs.expectedOutcome),
      ];
      try {
        const parsed = CdpActionInputSchema.safeParse(rawArgs);
        if (!parsed.success) {
          throw new NativeBridgeError("INVALID_ARGS", parsed.error.issues.map((i) => i.message).join("; "));
        }
        const args = parsed.data;
        enforceInputPolicy({ requiresForeground: false, requestedMode: args.inputMode });
        executionPhase = "in_flight";
        const result = await cdpManager.act({
          sessionId: args.sessionId,
          tabId: args.tabId,
          action: args.action,
          x: args.x,
          y: args.y,
          endX: args.endX,
          endY: args.endY,
          selector: args.selector,
          text: args.text,
          key: args.key,
          modifiers: args.modifiers,
          deltaX: args.deltaX,
          deltaY: args.deltaY,
          expectedOutcome: args.expectedOutcome,
        });
        const receipt = buildActionReceipt({
          backend: "cdp",
          action: args.action,
          target: { ...target, sessionId: result.sessionId, tabId: result.tabId },
          startedAtMs,
          executionStatus: "dispatched",
          verificationStatus: result.verificationStatus ?? (result.verified ? "passed" : "inconclusive"),
          resultCode: result.resultCode,
          evidence: {
            method: "cdp_input_dispatch",
            url: result.details.url,
            title: result.details.title,
            changedFields: result.details.changedFields,
            ...(result.expectedOutcome ? { expectedOutcome: result.expectedOutcome } : {}),
          },
          extraSecrets,
          sensitiveOverride: result.details.isPasswordField,
          legacyPayload: result,
        });
        return { content: [{ type: "text", text: JSON.stringify(receipt, null, 2) }] };
      } catch (err) {
        const errReceipt = buildActionErrorReceipt({
          backend: "cdp",
          action: rawArgs.action,
          target,
          startedAtMs,
          error: err,
          phase: executionPhase,
          extraSecrets,
        });
        return {
          isError: true as const,
          content: [{ type: "text" as const, text: JSON.stringify(errReceipt, null, 2) }],
        };
      }
    }
  );

  return server;
}
