import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { WindowBounds } from "./security.js";

const execFileAsync = promisify(execFile);

export interface NativeWindowInfo {
  windowId: number;
  pid: number;
  appName: string;
  bundleId: string;
  title: string;
  layer: number;
  isOnScreen: boolean;
  isFrontmost: boolean;
  bounds: WindowBounds;
}

export interface NativeCaptureResult {
  ok: true;
  windowId: number;
  appName: string;
  bundleId: string;
  title: string;
  bounds: WindowBounds;
  scaleFactor: number;
  imageWidth: number;
  imageHeight: number;
  coordinateUnit: "points";
  mimeType: string;
  dataBase64: string;
}

export interface NativeFocusResult {
  ok: true;
  activated: boolean;
  pid: number;
  appName: string;
  bundleId: string;
}

export interface NativeMouseResult {
  ok: true;
  action: string;
  x: number;
  y: number;
  activeApp: string;
}

export interface NativeKeyboardResult {
  ok: true;
  action: string;
  activeApp: string;
  method: string;
  verified: boolean;
}

export interface NativeAXElement {
  elementId: string;
  axPath: number[];
  parentId?: string | null;
  depth: number;
  role: string;
  subrole?: string | null;
  label: string;
  value?: string | null;
  enabled: boolean;
  focused: boolean;
  bounds?: WindowBounds | null;
  actions: string[];
}

export interface NativeObserveResult {
  ok: true;
  windowId: number;
  pid: number;
  appName: string;
  bundleId: string;
  title: string;
  bounds: WindowBounds;
  isFocused: boolean;
  totalNodesReturned: number;
  truncated: boolean;
  truncationReason?: string | null;
  elements: NativeAXElement[];
}

export interface NativeAXActionResult {
  ok: true;
  action: string;
  status: "action_sent" | "verified" | "unverified" | "failed";
  resultCode?:
    | "VERIFIED_SUCCESS"
    | "ACTION_DISPATCHED_UNVERIFIED"
    | "BACKGROUND_INPUT_UNSUPPORTED"
    | "USER_INTERFERENCE_DETECTED"
    | "FOREGROUND_PERMISSION_REQUIRED";
  inputMode?: string;
  method: string;
  verified: boolean;
  role: string;
  label: string;
  readBackValue?: string | null;
}

export class NativeBridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "NativeBridgeError";
  }
}

export function resolveBridgeBinaryPath(): string {
  if (process.env.MACOS_CONTROL_BRIDGE_PATH) {
    return process.env.MACOS_CONTROL_BRIDGE_PATH;
  }
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(__dirname, "..", "bin", "macos-control-bridge");
  if (!existsSync(candidate)) {
    throw new NativeBridgeError(
      "BRIDGE_NOT_BUILT",
      `Native Swift bridge binary not found at ${candidate}. Run 'npm run build:native' first.`
    );
  }
  return candidate;
}

export async function runNativeBridge<T>(
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<T> {
  if (options.signal?.aborted) {
    throw new NativeBridgeError("CANCELLED", "Operation was cancelled before execution.");
  }
  const binary = resolveBridgeBinaryPath();
  const timeout = options.timeoutMs ?? 15_000;
  try {
    const { stdout } = await execFileAsync(binary, args, {
      env: process.env,
      maxBuffer: 25 * 1024 * 1024,
      timeout,
      signal: options.signal,
    });
    return JSON.parse(stdout) as T;
  } catch (err: unknown) {
    const execErr = err as { name?: string; stderr?: string; stdout?: string; message?: string };
    if (execErr.name === "AbortError" || options.signal?.aborted) {
      throw new NativeBridgeError("CANCELLED", "Operation was cancelled.");
    }
    const rawStderr = execErr.stderr?.trim();
    if (rawStderr) {
      try {
        const parsed = JSON.parse(rawStderr) as { code?: string; error?: string };
        throw new NativeBridgeError(
          parsed.code ?? "NATIVE_ERROR",
          parsed.error ?? rawStderr
        );
      } catch (parseErr) {
        if (parseErr instanceof NativeBridgeError) {
          throw parseErr;
        }
      }
    }
    throw new NativeBridgeError(
      "NATIVE_EXEC_FAILED",
      execErr.message ?? "Failed to execute native macOS bridge"
    );
  }
}
