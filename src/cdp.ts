import { type ChildProcess, spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { NativeBridgeError } from "./native-bridge.js";
import { type ReceiptExpectedOutcomeEvidence, type VerificationStatus, isSensitiveTarget, redactSensitiveText } from "./receipt.js";
import { type CdpObserveScope, type ExpectedOutcome, type ExpectedOutcomeCondition, ExpectedOutcomeSchema } from "./schemas.js";
import { type ActionResultCode, type InputMode, resolveTrustedInputMode } from "./security.js";

const DEFAULT_CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const BASE_NAV_PROTOCOLS = new Set(["http:", "https:", "about:"]);

export interface CdpTabInfo {
  tabId: string;
  title: string;
  url: string;
  type: string;
  active: boolean;
}

export interface CdpElementContext {
  surface?: "overlay" | "dialog" | "page";
  dialog?: string;
  form?: string;
  region?: string;
  row?: string;
}

export interface CdpElementInfo {
  elementId: string;
  tag: string;
  role: string;
  label: string;
  value?: string;
  selector?: string;
  bounds: { x: number; y: number; width: number; height: number };
  inViewport?: boolean;
  focused?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  required?: boolean;
  invalid?: boolean;
  checked?: boolean | "mixed";
  selected?: boolean;
  expanded?: boolean;
  description?: string;
  validationMessage?: string;
  context?: CdpElementContext;
}

export interface CdpActiveSurface {
  kind: "dialog" | "alertdialog" | "overlay" | "popover" | "menu" | "listbox" | "page" | "uncertain";
  confidence: "high" | "medium" | "low";
  label?: string;
  selector?: string;
  modal?: boolean;
  triggerSelector?: string;
  uncertainReason?: string;
  candidatesCount?: number;
}

export interface CdpFeedbackItem {
  kind: "alert" | "live_region" | "validation_error" | "loading" | "empty_state" | "error_state";
  text: string;
  role?: string;
  selector?: string;
  inViewport: boolean;
}

export interface CdpObserveCoverage {
  scope: CdpObserveScope;
  matchedElements: number;
  returnedElements: number;
  omittedElements: number;
  truncated: boolean;
  scanCapReached?: boolean;
}

export interface CdpObserveResult {
  ok: true;
  sessionId: string;
  tabId: string;
  url: string;
  title: string;
  activeSurface: CdpActiveSurface;
  feedback: CdpFeedbackItem[];
  totalElements: number;
  coverage: CdpObserveCoverage;
  elements: CdpElementInfo[];
}

export interface CdpActionResult {
  ok: true;
  sessionId: string;
  tabId: string;
  action: string;
  resultCode: ActionResultCode;
  verified: boolean;
  verificationStatus?: VerificationStatus;
  expectedOutcome?: ReceiptExpectedOutcomeEvidence;
  details: {
    url: string;
    title: string;
    changedFields: string[];
    isPasswordField?: boolean;
  };
}

interface CdpTargetEntry {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

interface DomFingerprint {
  url: string;
  title: string;
  scrollX: number;
  scrollY: number;
  activeTag: string;
  activeValue: string;
  selectorValue: string;
  selectorScrollTop: number;
  selectorScrollLeft: number;
  isPasswordField: boolean;
}

const CDP_MODIFIER_BITS: Record<string, number> = {
  alt: 1,
  option: 1,
  ctrl: 2,
  control: 2,
  cmd: 4,
  command: 4,
  meta: 4,
  shift: 8,
};

const CDP_KEY_CODES: Record<string, { key: string; code: string; keyCode: number }> = {
  return: { key: "Enter", code: "Enter", keyCode: 13 },
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  space: { key: " ", code: "Space", keyCode: 32 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateExpectedOutcomeInput(raw: unknown): ExpectedOutcome {
  const parsed = ExpectedOutcomeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new NativeBridgeError(
      "INVALID_ARGS",
      `Invalid expectedOutcome: ${parsed.error.issues.map((i) => i.message).join("; ")}`
    );
  }
  return parsed.data;
}

export function validateNavigationUrl(
  rawUrl: string,
  allowFileUrls: boolean = ["1", "true"].includes((process.env.MACOS_CONTROL_CDP_ALLOW_FILE_URLS ?? "").trim().toLowerCase())
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new NativeBridgeError("INVALID_ARGS", `Invalid navigation URL: '${rawUrl}'.`);
  }
  if (parsed.protocol === "file:") {
    if (!allowFileUrls) {
      throw new NativeBridgeError(
        "SECURITY_VIOLATION",
        "file:// URLs are disabled by default in CDP mode. Set MACOS_CONTROL_CDP_ALLOW_FILE_URLS=1 in trusted env to allow."
      );
    }
    return parsed.toString();
  }
  if (!BASE_NAV_PROTOCOLS.has(parsed.protocol)) {
    throw new NativeBridgeError(
      "SECURITY_VIOLATION",
      `Disallowed URL protocol '${parsed.protocol}'. Allowed: http, https, about${allowFileUrls ? ", file" : ""}.`
    );
  }
  return parsed.toString();
}

export function assertLocalhostDebugUrl(wsUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    throw new NativeBridgeError("CDP_ERROR", `Invalid CDP WebSocket URL: '${wsUrl}'.`);
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new NativeBridgeError(
      "SECURITY_VIOLATION",
      `Refusing non-localhost CDP endpoint '${parsed.hostname}'.`
    );
  }
}

function isExecutableFile(filePath: string): boolean {
  if (!existsSync(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isHeadlessShellBinary(filePath: string): boolean {
  if (!isExecutableFile(filePath)) return false;
  try {
    const resolved = realpathSync(filePath);
    return path.basename(resolved) === "chrome-headless-shell" && !resolved.includes(".app/Contents/MacOS/");
  } catch {
    return false;
  }
}

function findHeadlessShellInDir(baseDir: string, prefixFilter?: string): string | null {
  if (!existsSync(baseDir)) return null;
  try {
    const entries = readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && (!prefixFilter || d.name.startsWith(prefixFilter)))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const entry of entries) {
      const level1 = path.join(baseDir, entry);
      const direct = path.join(level1, "chrome-headless-shell");
      if (isHeadlessShellBinary(direct)) return direct;
      for (const sub of readdirSync(level1, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue;
        const nested = path.join(level1, sub.name, "chrome-headless-shell");
        if (isHeadlessShellBinary(nested)) return nested;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function findHeadlessShellBinary(options: {
  env: NodeJS.ProcessEnv;
  homeDir: string;
  standardPaths?: string[];
  appInstallDirs?: string[];
}): string | null {
  const pathDirs = (options.env.PATH ?? "")
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);

  for (const dir of pathDirs) {
    const candidate = path.join(dir, "chrome-headless-shell");
    if (isHeadlessShellBinary(candidate)) return candidate;
  }

  const standardPaths = options.standardPaths ?? [
    "/opt/homebrew/bin/chrome-headless-shell",
    "/usr/local/bin/chrome-headless-shell",
    path.join(options.homeDir, ".local", "bin", "chrome-headless-shell"),
    path.join(options.homeDir, "bin", "chrome-headless-shell"),
  ];
  for (const binPath of standardPaths) {
    if (isHeadlessShellBinary(binPath)) return binPath;
  }

  const appInstallDirs = options.appInstallDirs ?? [
    path.join(options.homeDir, ".local", "share", "chrome-headless-shell"),
    "/Applications/chrome-headless-shell",
    path.join(options.homeDir, ".cache", "puppeteer", "chrome-headless-shell"),
  ];
  for (const dir of appInstallDirs) {
    const found = findHeadlessShellInDir(dir);
    if (found) return found;
  }

  return findHeadlessShellInDir(
    path.join(options.homeDir, "Library", "Caches", "ms-playwright"),
    "chromium_headless_shell-"
  );
}

export interface ChromeResolutionOptions {
  headless?: boolean;
  trustedMode?: InputMode;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  defaultChromePath?: string;
  standardPaths?: string[];
  appInstallDirs?: string[];
}

export function resolveChromeBinaryPath(headlessOrOptions: boolean | ChromeResolutionOptions = true): string {
  const options: ChromeResolutionOptions =
    typeof headlessOrOptions === "boolean" ? { headless: headlessOrOptions } : headlessOrOptions;
  const headless = options.headless ?? true;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const defaultChromePath = options.defaultChromePath ?? DEFAULT_CHROME_PATH;
  const trustedMode = options.trustedMode ?? resolveTrustedInputMode(env.MACOS_CONTROL_INPUT_MODE);
  const allowChromeFallback = ["1", "true"].includes(
    (env.MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK ?? "").trim().toLowerCase()
  );

  const override = env.MACOS_CONTROL_CDP_BROWSER_PATH?.trim();
  if (override) {
    if (!isExecutableFile(override)) {
      throw new NativeBridgeError(
        "CDP_BROWSER_NOT_FOUND",
        `Configured MACOS_CONTROL_CDP_BROWSER_PATH binary not found or not executable at '${override}'. Install chrome-headless-shell or point MACOS_CONTROL_CDP_BROWSER_PATH to an executable browser binary.`
      );
    }
    if (headless && !isHeadlessShellBinary(override) && trustedMode === "background_strict" && !allowChromeFallback) {
      throw new NativeBridgeError(
        "FOREGROUND_PERMISSION_REQUIRED",
        `MACOS_CONTROL_CDP_BROWSER_PATH selects a non-headless-shell browser ('${override}'), which is blocked in 'background_strict' mode to prevent macOS LaunchServices focus-stealing. Point MACOS_CONTROL_CDP_BROWSER_PATH to an executable chrome-headless-shell binary, or explicitly allow unsafe fallback via trusted env MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1 (or MACOS_CONTROL_INPUT_MODE=foreground).`
      );
    }
    return override;
  }

  if (headless) {
    const headlessShell = findHeadlessShellBinary({
      env,
      homeDir,
      standardPaths: options.standardPaths,
      appInstallDirs: options.appInstallDirs,
    });
    if (headlessShell) {
      return headlessShell;
    }

    if (trustedMode === "background_strict" && !allowChromeFallback) {
      throw new NativeBridgeError(
        "CDP_BROWSER_NOT_FOUND",
        "chrome-headless-shell was not found, and automatic fallback to Google Chrome.app is disabled in 'background_strict' mode to prevent macOS LaunchServices focus-stealing. Install chrome-headless-shell in PATH (e.g. /opt/homebrew/bin/chrome-headless-shell, /usr/local/bin/chrome-headless-shell, or ~/.local/bin/chrome-headless-shell, or via 'npx @puppeteer/browsers install chrome-headless-shell'), set MACOS_CONTROL_CDP_BROWSER_PATH=/path/to/chrome-headless-shell, or explicitly allow Google Chrome.app fallback via trusted env MACOS_CONTROL_CDP_ALLOW_CHROME_FALLBACK=1."
      );
    }
  }

  if (!isExecutableFile(defaultChromePath)) {
    throw new NativeBridgeError(
      "CDP_BROWSER_NOT_FOUND",
      `No compatible CDP browser found: chrome-headless-shell is missing and Google Chrome was not found at '${defaultChromePath}'. Install chrome-headless-shell (e.g. in PATH or via 'npx @puppeteer/browsers install chrome-headless-shell'), install Google Chrome, or set MACOS_CONTROL_CDP_BROWSER_PATH.`
    );
  }
  return defaultChromePath;
}

class CdpTabConnection {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private closed = false;

  constructor(private readonly wsUrl: string) {
    assertLocalhostDebugUrl(wsUrl);
    this.ws = new WebSocket(wsUrl);
  }

  async connect(timeoutMs = 10_000): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new NativeBridgeError("CDP_TIMEOUT", "Timed out connecting to CDP target."));
      }, timeoutMs);
      this.ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      this.ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new NativeBridgeError("CDP_DISCONNECTED", "Failed to connect to CDP WebSocket."));
        },
        { once: true }
      );
    });

    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message?: string };
      };
      if (msg.id !== undefined) {
        const entry = this.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new NativeBridgeError("CDP_ERROR", msg.error.message ?? "CDP command failed"));
          } else {
            entry.resolve(msg.result);
          }
        }
      }
    });

    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new NativeBridgeError("STALE_TARGET", "CDP target tab was closed or disconnected."));
        this.pending.delete(id);
      }
    });

    await this.send("Runtime.enable");
    await this.send("Page.enable");
  }

  isClosed(): boolean {
    return this.closed || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING;
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    if (this.isClosed()) {
      return Promise.reject(new NativeBridgeError("STALE_TARGET", "CDP target tab is closed."));
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new NativeBridgeError("CDP_TIMEOUT", `CDP command '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // Ignore close errors
    }
  }
}

interface ManagedSession {
  sessionId: string;
  process: ChildProcess;
  userDataDir: string;
  port: number;
  crashed: boolean;
  activeTabId: string | null;
  connections: Map<string, CdpTabConnection>;
  queue: Promise<void>;
}

export class CdpManager {
  private sessions = new Map<string, ManagedSession>();
  private activeSessionId: string | null = null;
  private sessionCounter = 0;

  private withSessionLock<T>(session: ManagedSession, fn: () => Promise<T>): Promise<T> {
    const next = session.queue.then(fn, fn);
    session.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  constructor(private readonly managerOptions: { resolutionOptions?: ChromeResolutionOptions } = {}) {
    process.once("exit", () => {
      this.cleanupSync();
    });
  }

  private cleanupSync(): void {
    for (const session of this.sessions.values()) {
      for (const conn of session.connections.values()) {
        conn.close();
      }
      try {
        session.process.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        rmSync(session.userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    this.sessions.clear();
  }

  async startSession(options: { url?: string; headless?: boolean; trustedMode?: InputMode } = {}): Promise<{
    sessionId: string;
    port: number;
    tabId: string;
    userDataDir: string;
  }> {
    const headless = options.headless ?? true;
    const browserBin = resolveChromeBinaryPath({
      ...this.managerOptions.resolutionOptions,
      headless,
      trustedMode: options.trustedMode ?? this.managerOptions.resolutionOptions?.trustedMode,
    });
    const isHeadlessShell = isHeadlessShellBinary(browserBin);
    const userDataDir = mkdtempSync(path.join(os.tmpdir(), "mcu-cdp-"));
    const initialUrl = options.url ? validateNavigationUrl(options.url) : "about:blank";

    const args = [
      `--user-data-dir=${userDataDir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--window-position=80,80",
      "--window-size=1200,800",
      ...(headless && !isHeadlessShell ? ["--headless=new"] : []),
      initialUrl,
    ];

    const proc = spawn(browserBin, args, { stdio: ["ignore", "ignore", "pipe"] });
    const sessionId = `cdp_${++this.sessionCounter}_${Date.now()}`;
    const session: ManagedSession = {
      sessionId,
      process: proc,
      userDataDir,
      port: 0,
      crashed: false,
      activeTabId: null,
      connections: new Map(),
      queue: Promise.resolve(),
    };

    proc.on("exit", () => {
      session.crashed = true;
      for (const conn of session.connections.values()) {
        conn.close();
      }
      session.connections.clear();
    });

    try {
      const activePortFile = path.join(userDataDir, "DevToolsActivePort");
      const deadline = Date.now() + 12_000;
      let port = 0;
      while (Date.now() < deadline) {
        if (session.crashed) {
          throw new NativeBridgeError("CDP_BROWSER_CRASHED", "Managed Chrome exited unexpectedly during startup.");
        }
        if (existsSync(activePortFile)) {
          const lines = readFileSync(activePortFile, "utf8").trim().split(/\r?\n/);
          const parsedPort = Number(lines[0]);
          if (Number.isInteger(parsedPort) && parsedPort > 0) {
            port = parsedPort;
            break;
          }
        }
        await sleep(50);
      }
      if (port <= 0) {
        throw new NativeBridgeError("CDP_TIMEOUT", "Timed out waiting for Chrome DevToolsActivePort.");
      }
      session.port = port;
      this.sessions.set(sessionId, session);
      this.activeSessionId = sessionId;

      const tabs = await this.fetchTargets(session);
      const firstPage = tabs.find((t) => t.type === "page") ?? tabs[0];
      if (!firstPage) {
        throw new NativeBridgeError("CDP_ERROR", "No page target found in managed Chrome session.");
      }
      session.activeTabId = firstPage.id;
      await this.getConnection(session, firstPage.id);

      return {
        sessionId,
        port,
        tabId: firstPage.id,
        userDataDir,
      };
    } catch (err) {
      this.sessions.delete(sessionId);
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = null;
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private getSession(sessionId?: string): ManagedSession {
    const id = sessionId ?? this.activeSessionId;
    if (!id) {
      throw new NativeBridgeError(
        "CDP_NO_SESSION",
        "No active managed CDP browser session. Call cdp_session(action='start') first."
      );
    }
    const session = this.sessions.get(id);
    if (!session) {
      throw new NativeBridgeError("STALE_TARGET", `CDP session '${id}' does not exist or was closed.`);
    }
    if (session.crashed || session.process.killed) {
      throw new NativeBridgeError("CDP_BROWSER_CRASHED", `Managed Chrome session '${id}' has exited.`);
    }
    return session;
  }

  private async fetchTargets(session: ManagedSession): Promise<CdpTargetEntry[]> {
    const res = await fetch(`http://127.0.0.1:${session.port}/json/list`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new NativeBridgeError("CDP_ERROR", `Failed to list CDP targets (HTTP ${res.status}).`);
    }
    return (await res.json()) as CdpTargetEntry[];
  }

  private async getConnection(session: ManagedSession, tabId?: string): Promise<{
    tabId: string;
    conn: CdpTabConnection;
  }> {
    const resolvedTabId = tabId ?? session.activeTabId;
    if (!resolvedTabId) {
      throw new NativeBridgeError("STALE_TARGET", "No active tab in managed CDP session.");
    }
    const existing = session.connections.get(resolvedTabId);
    if (existing && !existing.isClosed()) {
      return { tabId: resolvedTabId, conn: existing };
    }
    const targets = await this.fetchTargets(session);
    const target = targets.find((t) => t.id === resolvedTabId);
    if (!target || !target.webSocketDebuggerUrl) {
      throw new NativeBridgeError("STALE_TARGET", `CDP tab '${resolvedTabId}' was not found or has no debugger URL.`);
    }
    const conn = new CdpTabConnection(target.webSocketDebuggerUrl);
    await conn.connect();
    session.connections.set(resolvedTabId, conn);
    return { tabId: resolvedTabId, conn };
  }

  async getStatus(sessionId?: string) {
    if (!sessionId && !this.activeSessionId) {
      return { active: false, sessions: [] as Array<{ sessionId: string; port: number; activeTabId: string | null }> };
    }
    if (sessionId) {
      const s = this.getSession(sessionId);
      const tabs = await this.listTabs(s.sessionId);
      return { active: true, sessionId: s.sessionId, port: s.port, activeTabId: s.activeTabId, tabs };
    }
    const list = Array.from(this.sessions.values()).map((s) => ({
      sessionId: s.sessionId,
      port: s.port,
      activeTabId: s.activeTabId,
      crashed: s.crashed,
    }));
    return { active: list.length > 0, activeSessionId: this.activeSessionId, sessions: list };
  }

  async listTabs(sessionId?: string): Promise<CdpTabInfo[]> {
    const session = this.getSession(sessionId);
    const targets = await this.fetchTargets(session);
    return targets
      .filter((t) => t.type === "page")
      .map((t) => ({
        tabId: t.id,
        title: t.title,
        url: t.url,
        type: t.type,
        active: t.id === session.activeTabId,
      }));
  }

  async newTab(options: { sessionId?: string; url?: string } = {}): Promise<CdpTabInfo> {
    const session = this.getSession(options.sessionId);
    return this.withSessionLock(session, async () => {
      if (session.crashed) {
        throw new NativeBridgeError("CDP_BROWSER_CRASHED", `Managed Chrome session '${session.sessionId}' has exited.`);
      }
      const targetUrl = options.url ? validateNavigationUrl(options.url) : "about:blank";
      const { conn } = await this.getConnection(session);
      const created = await conn.send<{ targetId: string }>("Target.createTarget", {
        url: targetUrl,
        background: true,
      });
      session.activeTabId = created.targetId;
      await this.getConnection(session, created.targetId);
      return {
        tabId: created.targetId,
        title: "",
        url: targetUrl,
        type: "page",
        active: true,
      };
    });
  }

  async selectTab(options: { sessionId?: string; tabId: string }): Promise<CdpTabInfo> {
    const session = this.getSession(options.sessionId);
    return this.withSessionLock(session, async () => {
      if (session.crashed) {
        throw new NativeBridgeError("CDP_BROWSER_CRASHED", `Managed Chrome session '${session.sessionId}' has exited.`);
      }
      const tabs = await this.listTabs(session.sessionId);
      const found = tabs.find((t) => t.tabId === options.tabId);
      if (!found) {
        throw new NativeBridgeError("STALE_TARGET", `Tab '${options.tabId}' not found in session '${session.sessionId}'.`);
      }
      session.activeTabId = options.tabId;
      await this.getConnection(session, options.tabId);
      return { ...found, active: true };
    });
  }

  async closeTab(options: { sessionId?: string; tabId: string }): Promise<{ closed: true; tabId: string; activeTabId: string | null }> {
    const session = this.getSession(options.sessionId);
    return this.withSessionLock(session, async () => {
      if (session.crashed) {
        throw new NativeBridgeError("CDP_BROWSER_CRASHED", `Managed Chrome session '${session.sessionId}' has exited.`);
      }
      const conn = session.connections.get(options.tabId);
      if (conn) {
        conn.close();
        session.connections.delete(options.tabId);
      }
      const res = await fetch(`http://127.0.0.1:${session.port}/json/close/${encodeURIComponent(options.tabId)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        throw new NativeBridgeError("STALE_TARGET", `Failed to close tab '${options.tabId}' (HTTP ${res.status}).`);
      }
      if (session.activeTabId === options.tabId) {
        const remaining = await this.listTabs(session.sessionId).catch(() => []);
        session.activeTabId = remaining[0]?.tabId ?? null;
      }
      return { closed: true, tabId: options.tabId, activeTabId: session.activeTabId };
    });
  }

  async closeSession(sessionId?: string): Promise<{ closed: true; sessionId: string }> {
    const id = sessionId ?? this.activeSessionId;
    if (!id) {
      throw new NativeBridgeError("CDP_NO_SESSION", "No active CDP session to close.");
    }
    const session = this.sessions.get(id);
    if (!session) {
      throw new NativeBridgeError("STALE_TARGET", `CDP session '${id}' not found.`);
    }
    return this.withSessionLock(session, async () => {
      for (const conn of session.connections.values()) {
        conn.close();
      }
      session.connections.clear();
      try {
        session.process.kill("SIGKILL");
      } catch {
        // ignore
      }
      await sleep(150);
      try {
        rmSync(session.userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // ignore
      }
      this.sessions.delete(id);
      if (this.activeSessionId === id) {
        this.activeSessionId = this.sessions.keys().next().value ?? null;
      }
      return { closed: true, sessionId: id };
    });
  }

  async navigate(options: { sessionId?: string; tabId?: string; url: string; expectedOutcome?: ExpectedOutcome }) {
    const parsedOutcome = options.expectedOutcome
      ? validateExpectedOutcomeInput(options.expectedOutcome)
      : undefined;
    const session = this.getSession(options.sessionId);
    return this.withSessionLock(session, async () => {
      const { tabId, conn } = await this.getConnection(session, options.tabId);
      const safeUrl = validateNavigationUrl(options.url);
      const preSatisfied = parsedOutcome
        ? await this.evaluateExpectedCondition(conn, parsedOutcome.condition)
        : undefined;
      const navRes = await conn.send<{ errorText?: string }>("Page.navigate", { url: safeUrl });
      if (navRes.errorText) {
        throw new NativeBridgeError("CDP_NAV_FAILED", `Navigation failed: ${navRes.errorText}`);
      }
      const deadline = Date.now() + 10_000;
      let readyState = "";
      let currentUrl = "";
      let title = "";
      while (Date.now() < deadline) {
        const evalRes = await conn
          .send<{ result?: { value?: { readyState: string; url: string; title: string } } }>("Runtime.evaluate", {
            expression: "({ readyState: document.readyState, url: location.href, title: document.title })",
            returnByValue: true,
          })
          .catch(() => null);
        const val = evalRes?.result?.value;
        if (val) {
          readyState = val.readyState;
          currentUrl = val.url;
          title = val.title;
          if (readyState === "complete" && (currentUrl === safeUrl || safeUrl === "about:blank" || currentUrl.startsWith(safeUrl))) {
            break;
          }
        }
        await sleep(50);
      }

      if (parsedOutcome) {
        const outcomeResult = await this.verifyExpectedOutcome(conn, parsedOutcome, preSatisfied ?? false);
        const verified = outcomeResult.status === "passed";
        return {
          ok: true as const,
          sessionId: session.sessionId,
          tabId,
          url: currentUrl || safeUrl,
          title,
          readyState: readyState || "unknown",
          verified,
          verificationStatus: outcomeResult.status,
          expectedOutcome: outcomeResult,
          resultCode: (verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED") as ActionResultCode,
        };
      }

      const verified = readyState === "complete";
      return {
        ok: true as const,
        sessionId: session.sessionId,
        tabId,
        url: currentUrl,
        title,
        readyState,
        verified,
        resultCode: (verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED") as ActionResultCode,
      };
    });
  }

  async observe(
    options: {
      sessionId?: string;
      tabId?: string;
      maxElements?: number;
      scope?: CdpObserveScope;
      selector?: string;
      maxPayloadBytes?: number;
    } = {}
  ): Promise<CdpObserveResult> {
    const scope: CdpObserveScope = options.scope ?? "auto";
    if (scope === "selector" && !options.selector) {
      throw new NativeBridgeError("INVALID_ARGS", "selector is required when scope is 'selector'.");
    }
    if (options.selector && scope !== "selector") {
      throw new NativeBridgeError("INVALID_ARGS", "scope must be 'selector' when selector is provided.");
    }
    const maxElements = Math.max(1, Math.min(300, Math.floor(options.maxElements ?? 100)));
    const maxPayloadBytes = Math.max(4096, Math.min(262144, Math.floor(options.maxPayloadBytes ?? 65536)));
    const session = this.getSession(options.sessionId);
    const { tabId, conn } = await this.getConnection(session, options.tabId);

    const scopeJson = JSON.stringify(scope);
    const scopeSelectorJson = JSON.stringify(options.selector ?? null);

    type RawObservePayload = {
      scopeError?:
        | { status: "missing" }
        | { status: "ambiguous"; count: number }
        | { status: "invalid"; message: string };
      url: string;
      title: string;
      activeSurface: CdpActiveSurface;
      feedback: CdpFeedbackItem[];
      matchedElements: number;
      scanCapReached: boolean;
      elements: CdpElementInfo[];
    };

    const evalRes = await conn.send<{
      result?: { value?: RawObservePayload };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression: `(() => {
        const SCOPE = ${scopeJson};
        const SCOPE_SELECTOR = ${scopeSelectorJson};
        const MAX_ELEMENTS = ${maxElements};
        const MAX_SCAN_NODES = 1500;
        const MAX_FEEDBACK = 20;

        const cleanText = (s, maxLen = 100) => {
          if (!s) return '';
          const collapsed = String(s).replace(/\\s+/g, ' ').trim();
          return collapsed.length > maxLen ? collapsed.slice(0, maxLen) : collapsed;
        };

        const isUniqueSelector = (sel, target) => {
          if (!sel) return false;
          try {
            const matches = document.querySelectorAll(sel);
            return matches.length === 1 && matches[0] === target;
          } catch {
            return false;
          }
        };

        const RELIABLE_ATTRS = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder', 'title'];
        const ANCHOR_ATTRS = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name'];
        const SENSITIVE_ATTR_VAL_RE = /((?:password|passwd|pwd|secret|token|api[_-]?key|passphrase|credential)\s*[=:]|Bearer\s+)/i;

        const buildUniqueSelector = (el) => {
          if (!el || el.nodeType !== 1) return null;
          if (el.id && !SENSITIVE_ATTR_VAL_RE.test(el.id)) {
            const idSel = '#' + CSS.escape(el.id);
            if (isUniqueSelector(idSel, el)) return idSel;
          }

          const elTag = CSS.escape(el.tagName.toLowerCase());
          for (const attr of RELIABLE_ATTRS) {
            const val = el.getAttribute(attr);
            if (val && val.length > 0 && val.length <= 120 && !SENSITIVE_ATTR_VAL_RE.test(val)) {
              const attrSel = elTag + '[' + attr + '=' + CSS.escape(val) + ']';
              if (isUniqueSelector(attrSel, el)) return attrSel;
              if (el.tagName === 'INPUT' && el.type) {
                const typedSel = elTag + '[type=' + CSS.escape(el.type) + '][' + attr + '=' + CSS.escape(val) + ']';
                if (isUniqueSelector(typedSel, el)) return typedSel;
              }
            }
          }

          const parts = [];
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur !== el) {
              if (cur.id) {
                const anchor = '#' + CSS.escape(cur.id);
                if (isUniqueSelector(anchor, cur)) {
                  const cand = anchor + ' > ' + parts.join(' > ');
                  if (isUniqueSelector(cand, el)) return cand;
                }
              }
              for (const attr of ANCHOR_ATTRS) {
                const val = cur.getAttribute(attr);
                if (val && val.length > 0 && val.length <= 120 && !SENSITIVE_ATTR_VAL_RE.test(val)) {
                  const anchor = CSS.escape(cur.tagName.toLowerCase()) + '[' + attr + '=' + CSS.escape(val) + ']';
                  if (isUniqueSelector(anchor, cur)) {
                    const cand = anchor + ' > ' + parts.join(' > ');
                    if (isUniqueSelector(cand, el)) return cand;
                  }
                }
              }
            }

            const curTag = CSS.escape(cur.tagName.toLowerCase());
            let seg = curTag;
            if (cur.parentElement) {
              const sameTagSiblings = Array.from(cur.parentElement.children).filter(c => c.tagName === cur.tagName);
              if (sameTagSiblings.length > 1) {
                seg = curTag + ':nth-of-type(' + (sameTagSiblings.indexOf(cur) + 1) + ')';
              }
            }
            parts.unshift(seg);

            const pathSel = parts.join(' > ');
            if (isUniqueSelector(pathSel, el)) return pathSel;

            if (cur === document.documentElement) break;
            cur = cur.parentElement;
          }

          return null;
        };

        // 1. Validate explicit scope selector before scanning
        let scopeRoot = document;
        if (SCOPE === 'selector') {
          try {
            const matches = document.querySelectorAll(SCOPE_SELECTOR);
            if (matches.length === 0) {
              return { scopeError: { status: 'missing' } };
            }
            if (matches.length > 1) {
              return { scopeError: { status: 'ambiguous', count: matches.length } };
            }
            scopeRoot = matches[0];
          } catch (err) {
            return {
              scopeError: {
                status: 'invalid',
                message: err && err.message ? String(err.message) : 'Invalid CSS selector.',
              },
            };
          }
        }

        const vw = window.innerWidth || document.documentElement.clientWidth || 0;
        const vh = window.innerHeight || document.documentElement.clientHeight || 0;
        const rectInViewport = (r) => r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh;

        const isElementVisible = (el) => {
          if (!el || el.nodeType !== 1) return false;
          if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'hidden') return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return false;
            if (cur.getAttribute('aria-hidden') === 'true') return false;
            if (cur.tagName === 'DIALOG' && !cur.hasAttribute('open')) return false;
            const st = window.getComputedStyle(cur);
            if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0) return false;
            if (cur === document.documentElement) break;
            cur = cur.parentElement;
          }
          return true;
        };

        const resolveIdRefsText = (attrVal, maxLen = 160) => {
          if (!attrVal) return '';
          const ids = String(attrVal).trim().split(/\\s+/).filter(Boolean);
          const parts = [];
          for (const id of ids) {
            const ref = document.getElementById(id);
            if (ref) {
              const t = cleanText(ref.textContent, maxLen);
              if (t) parts.push(t);
            }
          }
          return cleanText(parts.join(' '), maxLen);
        };

        const getAccessibleName = (el) => {
          if (!el) return '';
          const labelledBy = resolveIdRefsText(el.getAttribute('aria-labelledby'), 100);
          if (labelledBy) return labelledBy;
          const ariaLabel = cleanText(el.getAttribute('aria-label'), 100);
          if (ariaLabel) return ariaLabel;

          const tag = el.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            if (el.labels && el.labels.length > 0) {
              const lblText = cleanText(Array.from(el.labels).map(l => l.textContent).join(' '), 100);
              if (lblText) return lblText;
            }
            const wrapLabel = el.closest('label');
            if (wrapLabel) {
              const cloneText = cleanText(wrapLabel.textContent, 100);
              if (cloneText) return cloneText;
            }
          }

          const role = (el.getAttribute('role') || '').trim().split(/\\s+/)[0] || '';
          if (
            tag === 'BUTTON' ||
            tag === 'A' ||
            tag === 'SUMMARY' ||
            tag === 'OPTION' ||
            ['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab'].includes(role)
          ) {
            const txt = cleanText(el.innerText || el.textContent, 100);
            if (txt) return txt;
          }

          const placeholder = cleanText(el.getAttribute('placeholder'), 100);
          if (placeholder) return placeholder;
          const titleAttr = cleanText(el.getAttribute('title'), 100);
          if (titleAttr) return titleAttr;
          const altAttr = cleanText(el.getAttribute('alt'), 100);
          if (altAttr) return altAttr;
          const nameAttr = cleanText(el.getAttribute('name'), 100);
          if (nameAttr) return nameAttr;
          return cleanText(el.innerText || el.textContent, 100);
        };

        const getSemanticRole = (el) => {
          const explicit = (el.getAttribute('role') || '').trim().split(/\\s+/)[0];
          if (explicit) return explicit;
          const tag = el.tagName.toLowerCase();
          if (tag === 'a' && el.hasAttribute('href')) return 'link';
          if (tag === 'button' || tag === 'summary') return 'button';
          if (tag === 'textarea') return 'textbox';
          if (tag === 'select') return 'combobox';
          if (tag === 'option') return 'option';
          if (tag === 'input') {
            const type = (el.getAttribute('type') || 'text').toLowerCase();
            if (type === 'checkbox') return 'checkbox';
            if (type === 'radio') return 'radio';
            if (type === 'range') return 'slider';
            if (type === 'number') return 'spinbutton';
            if (type === 'search') return 'searchbox';
            if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
            return 'textbox';
          }
          return tag;
        };

        const getSurfaceLabel = (el) => {
          if (!el) return '';
          const byId = resolveIdRefsText(el.getAttribute('aria-labelledby'), 80);
          if (byId) return byId;
          const ariaLabel = cleanText(el.getAttribute('aria-label'), 80);
          if (ariaLabel) return ariaLabel;
          const heading = el.querySelector('h1, h2, h3, h4, [role="heading"], legend');
          if (heading) {
            const hText = cleanText(heading.textContent, 80);
            if (hText) return hText;
          }
          return cleanText(el.getAttribute('title') || el.getAttribute('name'), 80);
        };

        const activeEl = document.activeElement && document.activeElement !== document.body && document.activeElement !== document.documentElement
          ? document.activeElement
          : null;

        // 2. Active surface detection (generic DOM + WAI-ARIA, no framework-specific selectors)
        const overlayTriggerMap = new Map();
        const expandedTriggers = Array.from(document.querySelectorAll('[aria-expanded="true"]')).filter(isElementVisible);
        const overlaySet = new Set();

        for (const trig of expandedTriggers) {
          const refs = ((trig.getAttribute('aria-controls') || '') + ' ' + (trig.getAttribute('aria-owns') || '')).trim().split(/\\s+/).filter(Boolean);
          for (const id of refs) {
            const target = document.getElementById(id);
            if (target && isElementVisible(target) && rectInViewport(target.getBoundingClientRect())) {
              overlaySet.add(target);
              overlayTriggerMap.set(target, trig);
            }
          }
        }

        for (const el of document.querySelectorAll('[role="listbox"], [role="menu"]')) {
          if (isElementVisible(el) && rectInViewport(el.getBoundingClientRect())) {
            overlaySet.add(el);
          }
        }
        try {
          for (const el of document.querySelectorAll('[popover]:popover-open')) {
            if (isElementVisible(el) && rectInViewport(el.getBoundingClientRect())) {
              overlaySet.add(el);
            }
          }
        } catch {}

        const dialogCandidates = Array.from(document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"]'))
          .filter(el => isElementVisible(el) && rectInViewport(el.getBoundingClientRect()));

        const getZIndex = (el) => {
          const z = parseInt(window.getComputedStyle(el).zIndex, 10);
          return Number.isFinite(z) ? z : 0;
        };

        const isModalSurface = (el) => {
          if (el.getAttribute('aria-modal') === 'true') return true;
          try {
            if (el.tagName === 'DIALOG' && el.matches(':modal')) return true;
          } catch {}
          return false;
        };

        const sortSurfaces = (list) => {
          return [...list].sort((a, b) => {
            const aFocus = activeEl && a.contains(activeEl) ? 1 : 0;
            const bFocus = activeEl && b.contains(activeEl) ? 1 : 0;
            if (aFocus !== bFocus) return bFocus - aFocus;

            // Prefer nested child surface over its outer parent
            if (a.contains(b) && a !== b) return 1;
            if (b.contains(a) && a !== b) return -1;

            const aModal = isModalSurface(a) ? 1 : 0;
            const bModal = isModalSurface(b) ? 1 : 0;
            if (aModal !== bModal) return bModal - aModal;

            const aTrig = overlayTriggerMap.has(a) ? 1 : 0;
            const bTrig = overlayTriggerMap.has(b) ? 1 : 0;
            if (aTrig !== bTrig) return bTrig - aTrig;

            const az = getZIndex(a);
            const bz = getZIndex(b);
            if (az !== bz) return bz - az;

            // Later in DOM order as tie-breaker only
            const pos = a.compareDocumentPosition(b);
            if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return 1;
            if (pos & Node.DOCUMENT_POSITION_PRECEDING) return -1;
            return 0;
          });
        };

        const sortedOverlays = sortSurfaces(Array.from(overlaySet));
        const sortedDialogs = sortSurfaces(dialogCandidates);
        const activeOverlay = sortedOverlays[0] || null;
        const activeDialog = sortedDialogs[0] || null;

        let activeSurface = { kind: 'page', confidence: 'high' };
        if (activeOverlay) {
          const role = (activeOverlay.getAttribute('role') || '').trim();
          const kind = role === 'listbox' ? 'listbox' : role === 'menu' ? 'menu' : activeOverlay.hasAttribute('popover') ? 'popover' : 'overlay';
          const trig = overlayTriggerMap.get(activeOverlay);
          const trigSel = trig ? buildUniqueSelector(trig) : null;
          const ovSel = buildUniqueSelector(activeOverlay);
          const ovLabel = getSurfaceLabel(activeOverlay) || (trig ? getAccessibleName(trig) : '');
          const ambiguousOverlays = sortedOverlays.length > 1 && (!activeEl || !activeOverlay.contains(activeEl)) && !overlayTriggerMap.has(activeOverlay);
          activeSurface = {
            kind: ambiguousOverlays ? 'uncertain' : kind,
            confidence: ambiguousOverlays ? 'medium' : 'high',
            ...(ovLabel ? { label: ovLabel } : {}),
            ...(ovSel ? { selector: ovSel } : {}),
            ...(trigSel ? { triggerSelector: trigSel } : {}),
            ...(ambiguousOverlays ? { uncertainReason: 'Multiple visible overlays without focus or aria-controls linkage.', candidatesCount: sortedOverlays.length } : {}),
          };
        } else if (activeDialog) {
          const role = (activeDialog.getAttribute('role') || '').trim();
          const modal = isModalSurface(activeDialog);
          const dlgSel = buildUniqueSelector(activeDialog);
          const dlgLabel = getSurfaceLabel(activeDialog);
          const ambiguousDialogs =
            sortedDialogs.length > 1 &&
            !modal &&
            (!activeEl || !activeDialog.contains(activeEl)) &&
            !sortedDialogs.some(d => d !== activeDialog && d.contains(activeDialog));
          activeSurface = {
            kind: ambiguousDialogs ? 'uncertain' : role === 'alertdialog' ? 'alertdialog' : 'dialog',
            confidence: ambiguousDialogs ? 'low' : 'high',
            modal,
            ...(dlgLabel ? { label: dlgLabel } : {}),
            ...(dlgSel ? { selector: dlgSel } : {}),
            ...(ambiguousDialogs ? { uncertainReason: 'Multiple visible non-modal dialog/panel surfaces without focus.', candidatesCount: sortedDialogs.length } : {}),
          };
        } else if (SCOPE === 'active_surface') {
          activeSurface = {
            kind: 'uncertain',
            confidence: 'low',
            uncertainReason: 'No active dialog, drawer, popover, or expanded overlay detected.',
          };
        }

        // 3. Visible UI feedback collection (bounded, never dumps body.innerText)
        const feedback = [];
        const feedbackSeen = new Set();
        const addFeedback = (kind, el, text) => {
          if (feedback.length >= MAX_FEEDBACK) return;
          const clean = cleanText(text, 200);
          if (!clean) return;
          const key = kind + '|' + clean;
          if (feedbackSeen.has(key)) return;
          feedbackSeen.add(key);
          const sel = el ? buildUniqueSelector(el) : null;
          const r = el ? el.getBoundingClientRect() : null;
          const role = el ? (el.getAttribute('role') || el.tagName.toLowerCase()) : undefined;
          feedback.push({
            kind,
            text: clean,
            ...(role ? { role } : {}),
            ...(sel ? { selector: sel } : {}),
            inViewport: r ? rectInViewport(r) : false,
          });
        };

        for (const el of document.querySelectorAll('[role="alert"], [role="status"], [aria-live="polite"], [aria-live="assertive"], output')) {
          if (feedback.length >= MAX_FEEDBACK) break;
          if (!isElementVisible(el)) continue;
          const role = (el.getAttribute('role') || '').trim();
          const kind = role === 'alert' ? 'alert' : 'live_region';
          addFeedback(kind, el, el.textContent);
        }

        for (const el of document.querySelectorAll('[aria-busy="true"], [role="progressbar"], progress')) {
          if (feedback.length >= MAX_FEEDBACK) break;
          if (!isElementVisible(el)) continue;
          const txt = getAccessibleName(el) || el.getAttribute('aria-valuetext') || cleanText(el.textContent, 120) || 'Loading';
          addFeedback('loading', el, txt);
        }

        for (const el of document.querySelectorAll('[aria-errormessage]')) {
          if (feedback.length >= MAX_FEEDBACK) break;
          if (!isElementVisible(el)) continue;
          const errIds = (el.getAttribute('aria-errormessage') || '').trim().split(/\\s+/).filter(Boolean);
          for (const id of errIds) {
            const ref = document.getElementById(id);
            if (ref && isElementVisible(ref)) {
              addFeedback('validation_error', ref, ref.textContent);
            }
          }
        }

        for (const tbody of document.querySelectorAll('table tbody')) {
          if (feedback.length >= MAX_FEEDBACK) break;
          if (!isElementVisible(tbody)) continue;
          const rows = Array.from(tbody.querySelectorAll('tr'));
          if (rows.length === 0) {
            addFeedback('empty_state', tbody, 'Empty table');
          } else if (rows.length === 1) {
            const cells = rows[0].querySelectorAll('td, th');
            if (cells.length === 1 && cells[0].hasAttribute('colspan')) {
              const t = cleanText(cells[0].textContent, 200);
              if (t) addFeedback('empty_state', cells[0], t);
            }
          }
        }

        // 4. Interactive element collection
        const INTERACTIVE_SELECTOR = [
          'a[href]',
          'button',
          'input:not([type="hidden"])',
          'textarea',
          'select',
          'summary',
          '[contenteditable=""]',
          '[contenteditable="true"]',
          '[role="button"]',
          '[role="link"]',
          '[role="textbox"]',
          '[role="searchbox"]',
          '[role="combobox"]',
          '[role="listbox"]',
          '[role="option"]',
          '[role="menuitem"]',
          '[role="menuitemcheckbox"]',
          '[role="menuitemradio"]',
          '[role="tab"]',
          '[role="checkbox"]',
          '[role="radio"]',
          '[role="switch"]',
          '[role="spinbutton"]',
          '[role="slider"]',
          '[tabindex]',
        ].join(', ');

        let rawNodes = [];
        let scanCapReached = false;
        if (SCOPE === 'active_surface') {
          const roots = [];
          if (activeOverlay) roots.push(activeOverlay);
          if (activeDialog && activeDialog !== activeOverlay) roots.push(activeDialog);
          const seen = new Set();
          for (const root of roots) {
            for (const n of root.querySelectorAll(INTERACTIVE_SELECTOR)) {
              if (!seen.has(n)) {
                seen.add(n);
                rawNodes.push(n);
              }
            }
          }
        } else if (SCOPE === 'selector') {
          const seen = new Set();
          if (scopeRoot.matches && scopeRoot.matches(INTERACTIVE_SELECTOR)) {
            seen.add(scopeRoot);
            rawNodes.push(scopeRoot);
          }
          for (const n of scopeRoot.querySelectorAll(INTERACTIVE_SELECTOR)) {
            if (!seen.has(n)) {
              seen.add(n);
              rawNodes.push(n);
            }
          }
        } else if (SCOPE === 'auto') {
          // Collect priority surfaces independently before background DOM scan so >MAX_SCAN_NODES
          // background elements never starve focused elements, active overlays, or active dialogs.
          const seen = new Set();
          const addNode = (n) => {
            if (!n || seen.has(n)) return;
            seen.add(n);
            rawNodes.push(n);
          };
          if (activeEl && activeEl.matches && activeEl.matches(INTERACTIVE_SELECTOR)) {
            addNode(activeEl);
          }
          if (activeOverlay) {
            const trig = overlayTriggerMap.get(activeOverlay);
            if (trig) addNode(trig);
            if (activeOverlay.matches && activeOverlay.matches(INTERACTIVE_SELECTOR)) addNode(activeOverlay);
            for (const n of activeOverlay.querySelectorAll(INTERACTIVE_SELECTOR)) addNode(n);
          }
          if (activeDialog && activeDialog !== activeOverlay) {
            if (activeDialog.matches && activeDialog.matches(INTERACTIVE_SELECTOR)) addNode(activeDialog);
            for (const n of activeDialog.querySelectorAll(INTERACTIVE_SELECTOR)) addNode(n);
          }
          for (const n of document.querySelectorAll(INTERACTIVE_SELECTOR)) {
            if (rawNodes.length >= MAX_SCAN_NODES) {
              if (!seen.has(n)) {
                scanCapReached = true;
                break;
              }
            }
            addNode(n);
          }
        } else {
          rawNodes = Array.from(document.querySelectorAll(INTERACTIVE_SELECTOR));
        }

        const candidates = [];
        for (let i = 0; i < rawNodes.length; i++) {
          if (candidates.length >= MAX_SCAN_NODES) {
            scanCapReached = true;
            break;
          }
          const el = rawNodes[i];
          if (!isElementVisible(el)) continue;

          const r = el.getBoundingClientRect();
          const inVp = rectInViewport(r);
          const tag = el.tagName.toLowerCase();
          const role = getSemanticRole(el);
          const isFocused = el === activeEl;
          const isDisabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.closest('fieldset[disabled]'));
          const isReadOnly = Boolean(el.readOnly || el.getAttribute('aria-readonly') === 'true');
          const isRequired = Boolean(el.required || el.getAttribute('aria-required') === 'true');
          const isInvalid = Boolean(
            el.getAttribute('aria-invalid') === 'true' ||
            (typeof el.willValidate === 'boolean' && el.willValidate && typeof el.checkValidity === 'function' && !el.checkValidity())
          );

          const inOverlay = Boolean(activeOverlay && (activeOverlay.contains(el) || overlayTriggerMap.get(activeOverlay) === el));
          const inDialog = Boolean(activeDialog && activeDialog.contains(el));

          // 6 deterministic priority tiers for scope='auto':
          // 1: focused, 2: active overlay, 3: active dialog, 4: invalid/required/submit, 5: inViewport, 6: off-screen/background
          let tier = 6;
          if (isFocused) tier = 1;
          else if (inOverlay) tier = 2;
          else if (inDialog) tier = 3;
          else if (isInvalid || (isRequired && typeof el.value === 'string' && el.value.length === 0)) tier = 4;
          else if (inVp) tier = 5;

          candidates.push({ el, r, inVp, tag, role, isFocused, isDisabled, isReadOnly, isRequired, isInvalid, inOverlay, inDialog, tier, order: i });
        }

        const ordered = SCOPE === 'auto'
          ? [...candidates].sort((a, b) => (a.tier !== b.tier ? a.tier - b.tier : a.order - b.order))
          : candidates;

        const selected = ordered.slice(0, MAX_ELEMENTS);

        const elements = selected.map((item, idx) => {
          const { el, r, inVp, tag, role, isFocused, isDisabled, isReadOnly, isRequired, isInvalid, inOverlay, inDialog } = item;
          const sel = buildUniqueSelector(el);
          const label = getAccessibleName(el);

          let safeValue;
          if (typeof el.value === 'string' && el.value.length > 0) {
            const isPwd = tag === 'input' && (el.type || '').toLowerCase() === 'password';
            safeValue = isPwd ? '[REDACTED]' : el.value.slice(0, 120);
          }

          let checked;
          const ariaChecked = el.getAttribute('aria-checked');
          if (ariaChecked === 'true') checked = true;
          else if (ariaChecked === 'false') checked = false;
          else if (ariaChecked === 'mixed') checked = 'mixed';
          else if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) checked = Boolean(el.checked);

          let selectedState;
          const ariaSelected = el.getAttribute('aria-selected');
          if (ariaSelected === 'true') selectedState = true;
          else if (ariaSelected === 'false') selectedState = false;
          else if (tag === 'option') selectedState = Boolean(el.selected);

          let expandedState;
          const ariaExpanded = el.getAttribute('aria-expanded');
          if (ariaExpanded === 'true') expandedState = true;
          else if (ariaExpanded === 'false') expandedState = false;
          else if (tag === 'summary' && el.parentElement && el.parentElement.tagName === 'DETAILS') {
            expandedState = Boolean(el.parentElement.open);
          }

          const description = resolveIdRefsText(el.getAttribute('aria-describedby'), 160);
          let validationMessage = resolveIdRefsText(el.getAttribute('aria-errormessage'), 160);
          if (!validationMessage && isInvalid && typeof el.validationMessage === 'string' && el.validationMessage) {
            validationMessage = cleanText(el.validationMessage, 160);
          }

          if (isInvalid && validationMessage) {
            addFeedback('validation_error', el, validationMessage);
          }

          const dlgEl = el.closest('dialog[open], [role="dialog"], [role="alertdialog"]');
          const formEl = el.closest('form');
          const regionEl = el.closest('fieldset, [role="region"], section[aria-label], section[aria-labelledby], nav[aria-label]');
          const rowEl = el.closest('tr, [role="row"]');

          const dlgCtx = dlgEl ? getSurfaceLabel(dlgEl) : '';
          const formCtx = formEl ? getSurfaceLabel(formEl) : '';
          const regionCtx = regionEl ? getSurfaceLabel(regionEl) : '';
          let rowCtx = '';
          if (rowEl) {
            const cells = Array.from(rowEl.querySelectorAll('th, td, [role="gridcell"], [role="cell"], [role="rowheader"]'))
              .map(c => cleanText(c.textContent, 40))
              .filter(Boolean);
            if (cells.length > 0) {
              rowCtx = cleanText(cells.slice(0, 4).join(' | '), 140);
            }
          }

          const surfaceCtx = inOverlay ? 'overlay' : inDialog ? 'dialog' : (activeOverlay || activeDialog ? 'page' : undefined);
          const ctx = {};
          if (surfaceCtx) ctx.surface = surfaceCtx;
          if (dlgCtx) ctx.dialog = dlgCtx;
          if (formCtx) ctx.form = formCtx;
          if (regionCtx) ctx.region = regionCtx;
          if (rowCtx) ctx.row = rowCtx;

          return {
            elementId: 'dom_' + (idx + 1),
            tag,
            role,
            label,
            ...(safeValue !== undefined ? { value: safeValue } : {}),
            ...(sel ? { selector: sel } : {}),
            bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
            inViewport: inVp,
            ...(isFocused ? { focused: true } : {}),
            ...(isDisabled ? { disabled: true } : {}),
            ...(isReadOnly ? { readOnly: true } : {}),
            ...(isRequired ? { required: true } : {}),
            ...(isInvalid ? { invalid: true } : {}),
            ...(checked !== undefined ? { checked } : {}),
            ...(selectedState !== undefined ? { selected: selectedState } : {}),
            ...(expandedState !== undefined ? { expanded: expandedState } : {}),
            ...(description ? { description } : {}),
            ...(validationMessage ? { validationMessage } : {}),
            ...(Object.keys(ctx).length > 0 ? { context: ctx } : {}),
          };
        });

        return {
          url: location.href,
          title: document.title,
          activeSurface,
          feedback,
          matchedElements: candidates.length,
          scanCapReached,
          elements,
        };
      })()`,
      returnByValue: true,
    });

    if (evalRes.exceptionDetails) {
      const desc =
        evalRes.exceptionDetails.exception?.description ?? evalRes.exceptionDetails.text ?? "DOM observation failed.";
      throw new NativeBridgeError("CDP_ERROR", desc);
    }

    const raw = evalRes.result?.value;
    if (!raw) {
      throw new NativeBridgeError("CDP_ERROR", "DOM observation returned no data.");
    }

    if (raw.scopeError) {
      if (raw.scopeError.status === "ambiguous") {
        throw new NativeBridgeError(
          "AMBIGUOUS_TARGET",
          `Scope selector '${options.selector}' matched ${raw.scopeError.count} elements; a unique selector is required.`
        );
      }
      if (raw.scopeError.status === "invalid") {
        throw new NativeBridgeError(
          "INVALID_ARGS",
          `Invalid CSS scope selector '${options.selector}': ${raw.scopeError.message}`
        );
      }
      throw new NativeBridgeError("STALE_TARGET", `Scope selector '${options.selector}' was not found in DOM.`);
    }

    const redactOpt = (s?: string) => (s !== undefined ? redactSensitiveText(s) : undefined);
    let sanitizedElements: CdpElementInfo[] = raw.elements.map((el) => {
      const sensitive = isSensitiveTarget({ role: el.role, label: el.label, selector: el.selector });
      return {
        ...el,
        label: redactSensitiveText(el.label),
        ...(el.selector !== undefined ? { selector: redactSensitiveText(el.selector) } : {}),
        ...(el.value !== undefined
          ? { value: sensitive ? "[REDACTED]" : redactSensitiveText(el.value) }
          : {}),
        ...(el.description !== undefined ? { description: redactOpt(el.description) } : {}),
        ...(el.validationMessage !== undefined ? { validationMessage: redactOpt(el.validationMessage) } : {}),
        ...(el.context
          ? {
              context: {
                ...(el.context.surface ? { surface: el.context.surface } : {}),
                ...(el.context.dialog ? { dialog: redactSensitiveText(el.context.dialog) } : {}),
                ...(el.context.form ? { form: redactSensitiveText(el.context.form) } : {}),
                ...(el.context.region ? { region: redactSensitiveText(el.context.region) } : {}),
                ...(el.context.row ? { row: redactSensitiveText(el.context.row) } : {}),
              },
            }
          : {}),
      };
    });

    let sanitizedFeedback: CdpFeedbackItem[] = raw.feedback.map((f) => ({
      ...f,
      text: redactSensitiveText(f.text),
      ...(f.selector !== undefined ? { selector: redactSensitiveText(f.selector) } : {}),
    }));

    const activeSurface: CdpActiveSurface = {
      ...raw.activeSurface,
      ...(raw.activeSurface.label !== undefined ? { label: redactSensitiveText(raw.activeSurface.label) } : {}),
      ...(raw.activeSurface.selector !== undefined ? { selector: redactSensitiveText(raw.activeSurface.selector) } : {}),
      ...(raw.activeSurface.triggerSelector !== undefined
        ? { triggerSelector: redactSensitiveText(raw.activeSurface.triggerSelector) }
        : {}),
    };

    const buildResult = (
      elems: CdpElementInfo[],
      fb: CdpFeedbackItem[],
      byteTruncated = false
    ): CdpObserveResult => {
      const omitted = Math.max(0, raw.matchedElements - elems.length);
      return {
        ok: true as const,
        sessionId: session.sessionId,
        tabId,
        url: redactSensitiveText(raw.url),
        title: redactSensitiveText(raw.title),
        activeSurface,
        feedback: fb,
        totalElements: elems.length,
        coverage: {
          scope,
          matchedElements: raw.matchedElements,
          returnedElements: elems.length,
          omittedElements: omitted,
          truncated: omitted > 0 || raw.scanCapReached || byteTruncated,
          ...(raw.scanCapReached ? { scanCapReached: true } : {}),
        },
        elements: elems,
      };
    };

    let result = buildResult(sanitizedElements, sanitizedFeedback);
    if (Buffer.byteLength(JSON.stringify(result, null, 2), "utf8") > maxPayloadBytes) {
      let lo = 0;
      let hi = sanitizedElements.length;
      let best = 0;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = buildResult(sanitizedElements.slice(0, mid), sanitizedFeedback, true);
        if (Buffer.byteLength(JSON.stringify(candidate, null, 2), "utf8") <= maxPayloadBytes) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      sanitizedElements = sanitizedElements.slice(0, best);

      // If metadata + feedback alone still exceed maxPayloadBytes (e.g. multibyte UTF-8), trim feedback too.
      let fbBest = sanitizedFeedback.length;
      if (
        Buffer.byteLength(JSON.stringify(buildResult(sanitizedElements, sanitizedFeedback, true), null, 2), "utf8") >
        maxPayloadBytes
      ) {
        let fLo = 0;
        let fHi = sanitizedFeedback.length;
        fbBest = 0;
        while (fLo <= fHi) {
          const fMid = Math.floor((fLo + fHi) / 2);
          const candidate = buildResult(sanitizedElements, sanitizedFeedback.slice(0, fMid), true);
          if (Buffer.byteLength(JSON.stringify(candidate, null, 2), "utf8") <= maxPayloadBytes) {
            fbBest = fMid;
            fLo = fMid + 1;
          } else {
            fHi = fMid - 1;
          }
        }
        sanitizedFeedback = sanitizedFeedback.slice(0, fbBest);
      }

      result = buildResult(sanitizedElements, sanitizedFeedback, true);
    }

    return result;
  }

  async screenshot(options: { sessionId?: string; tabId?: string } = {}) {
    const session = this.getSession(options.sessionId);
    const { tabId, conn } = await this.getConnection(session, options.tabId);
    const shot = await conn.send<{ data?: string }>("Page.captureScreenshot", { format: "png" });
    if (!shot.data) {
      throw new NativeBridgeError("CDP_ERROR", "Page.captureScreenshot returned empty image data.");
    }
    return {
      ok: true as const,
      sessionId: session.sessionId,
      tabId,
      mimeType: "image/png",
      dataBase64: shot.data,
    };
  }

  private async readFingerprint(conn: CdpTabConnection, selector?: string): Promise<DomFingerprint> {
    const selJson = JSON.stringify(selector ?? null);
    const evalRes = await conn.send<{ result?: { value?: DomFingerprint } }>("Runtime.evaluate", {
      expression: `(() => {
        const sel = ${selJson};
        let target = null;
        if (sel) {
          try {
            const matches = document.querySelectorAll(sel);
            if (matches.length === 1) target = matches[0];
          } catch {}
        }
        const active = document.activeElement;
        return {
          url: location.href,
          title: document.title,
          scrollX: Math.round(window.scrollX),
          scrollY: Math.round(window.scrollY),
          activeTag: active ? active.tagName.toLowerCase() : '',
          activeValue: active && typeof active.value === 'string' ? active.value : '',
          selectorValue: target && typeof target.value === 'string' ? target.value : '',
          selectorScrollTop: target ? Math.round(target.scrollTop) : 0,
          selectorScrollLeft: target ? Math.round(target.scrollLeft) : 0,
          isPasswordField: Boolean((target && target.type === 'password') || (active && active.type === 'password'))
        };
      })()`,
      returnByValue: true,
    });
    return (
      evalRes.result?.value ?? {
        url: "",
        title: "",
        scrollX: 0,
        scrollY: 0,
        activeTag: "",
        activeValue: "",
        selectorValue: "",
        selectorScrollTop: 0,
        selectorScrollLeft: 0,
        isPasswordField: false,
      }
    );
  }

  private async resolvePoint(
    conn: CdpTabConnection,
    x?: number,
    y?: number,
    selector?: string
  ): Promise<{ x: number; y: number }> {
    if (x !== undefined && y !== undefined) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new NativeBridgeError("INVALID_ARGS", "Coordinates x and y must be finite numbers.");
      }
      return { x, y };
    }
    if (selector) {
      const res = await conn.send<{
        result?: {
          value?:
            | { status: "ok"; x: number; y: number }
            | { status: "missing" }
            | { status: "ambiguous"; count: number }
            | { status: "invalid"; message: string };
        };
      }>("Runtime.evaluate", {
        expression: `(() => {
          try {
            const matches = document.querySelectorAll(${JSON.stringify(selector)});
            if (matches.length === 0) return { status: 'missing' };
            if (matches.length > 1) return { status: 'ambiguous', count: matches.length };
            const r = matches[0].getBoundingClientRect();
            return { status: 'ok', x: r.left + r.width / 2, y: r.top + r.height / 2 };
          } catch (err) {
            return { status: 'invalid', message: err && err.message ? String(err.message) : 'Invalid CSS selector.' };
          }
        })()`,
        returnByValue: true,
      });
      const val = res.result?.value;
      if (val?.status === "ok") {
        return { x: val.x, y: val.y };
      }
      if (val?.status === "ambiguous") {
        throw new NativeBridgeError(
          "AMBIGUOUS_TARGET",
          `Selector '${selector}' matched ${val.count} elements; a unique selector is required.`
        );
      }
      if (val?.status === "invalid") {
        throw new NativeBridgeError("INVALID_ARGS", `Invalid CSS selector '${selector}': ${val.message}`);
      }
      throw new NativeBridgeError("STALE_TARGET", `Selector '${selector}' was not found in DOM.`);
    }
    throw new NativeBridgeError("INVALID_ARGS", "Provide either (x, y) coordinates or selector.");
  }

  private async evaluateExpectedCondition(
    conn: CdpTabConnection,
    condition: ExpectedOutcomeCondition,
    timeoutMs = 2_000
  ): Promise<boolean> {
    const boundedTimeout = Math.max(50, Math.min(15_000, timeoutMs));
    if (condition.type === "url_matches") {
      const res = await conn.send<{
        result?: { value?: string };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(
        "Runtime.evaluate",
        {
          expression: "location.href",
          returnByValue: true,
        },
        boundedTimeout
      );
      if (res.exceptionDetails) {
        throw new NativeBridgeError(
          "CDP_ERROR",
          res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "URL observation failed."
        );
      }
      if (typeof res.result?.value !== "string") {
        throw new NativeBridgeError("CDP_ERROR", "URL observation returned no string value.");
      }
      const href = res.result.value;
      if (condition.matchMode === "exact") return href === condition.pattern;
      return href.includes(condition.pattern);
    }

    const condJson = JSON.stringify(condition);
    const evalRes = await conn.send<{
      result?: { value?: boolean };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
        const cond = ${condJson};
        const isVisible = (el) => {
          if (!el) return false;
          const st = window.getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) <= 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        if (cond.type === 'element_visible') {
          return isVisible(document.querySelector(cond.selector));
        }
        if (cond.type === 'element_hidden') {
          return !isVisible(document.querySelector(cond.selector));
        }
        if (cond.type === 'text_equals') {
          const el = document.querySelector(cond.selector);
          if (!el) return false;
          const actual = (el.textContent ?? '').trim();
          return actual === cond.text.trim();
        }
        if (cond.type === 'value_equals') {
          const el = document.querySelector(cond.selector);
          if (!el || typeof el.value !== 'string') return false;
          return el.value === cond.value;
        }
        if (cond.type === 'element_count') {
          return document.querySelectorAll(cond.selector).length === cond.count;
        }
        return false;
      })()`,
        returnByValue: true,
      },
      boundedTimeout
    );
    if (evalRes.exceptionDetails) {
      const desc = evalRes.exceptionDetails.exception?.description ?? evalRes.exceptionDetails.text ?? "Condition evaluation failed.";
      if (/SyntaxError|not a valid selector/i.test(desc)) {
        throw new NativeBridgeError("INVALID_ARGS", `Invalid CSS selector: ${desc}`);
      }
      throw new NativeBridgeError("CDP_ERROR", desc);
    }
    if (typeof evalRes.result?.value !== "boolean") {
      throw new NativeBridgeError("CDP_ERROR", "Condition evaluation returned non-boolean result.");
    }
    return evalRes.result.value;
  }

  private async verifyExpectedOutcome(
    conn: CdpTabConnection,
    expectedOutcome: ExpectedOutcome,
    preSatisfied: boolean
  ): Promise<ReceiptExpectedOutcomeEvidence> {
    const startedAt = Date.now();
    const deadline = startedAt + expectedOutcome.timeoutMs;
    let attempts = 0;
    let postSatisfied = false;

    while (true) {
      attempts += 1;
      try {
        const remainingMs = Math.max(50, deadline - Date.now());
        postSatisfied = await this.evaluateExpectedCondition(conn, expectedOutcome.condition, remainingMs);
        if (expectedOutcome.mode === "state_transition") {
          if (preSatisfied) {
            return {
              type: expectedOutcome.condition.type,
              mode: expectedOutcome.mode,
              status: "failed",
              preSatisfied: true,
              postSatisfied,
              attempts,
              durationMs: Date.now() - startedAt,
              reason: "Condition was already satisfied before dispatch; state transition did not occur.",
            };
          }
          if (postSatisfied) {
            return {
              type: expectedOutcome.condition.type,
              mode: expectedOutcome.mode,
              status: "passed",
              preSatisfied: false,
              postSatisfied: true,
              attempts,
              durationMs: Date.now() - startedAt,
            };
          }
        } else if (postSatisfied) {
          return {
            type: expectedOutcome.condition.type,
            mode: expectedOutcome.mode,
            status: "passed",
            preSatisfied,
            postSatisfied: true,
            attempts,
            durationMs: Date.now() - startedAt,
          };
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransientContextReset =
          err instanceof NativeBridgeError &&
          err.code === "CDP_ERROR" &&
          /Execution context was destroyed|Cannot find context/i.test(msg);
        if (!isTransientContextReset || Date.now() >= deadline) {
          return {
            type: expectedOutcome.condition.type,
            mode: expectedOutcome.mode,
            status: "inconclusive",
            preSatisfied,
            attempts,
            durationMs: Date.now() - startedAt,
            reason: msg,
          };
        }
      }

      if (Date.now() >= deadline) {
        return {
          type: expectedOutcome.condition.type,
          mode: expectedOutcome.mode,
          status: "failed",
          preSatisfied,
          postSatisfied: false,
          attempts,
          durationMs: Date.now() - startedAt,
          reason: `Expected outcome '${expectedOutcome.condition.type}' was not satisfied within ${expectedOutcome.timeoutMs}ms.`,
        };
      }
      await sleep(Math.min(expectedOutcome.pollIntervalMs, Math.max(1, deadline - Date.now())));
    }
  }

  async act(options: {
    sessionId?: string;
    tabId?: string;
    action: "click" | "double_click" | "text_input" | "key_press" | "scroll" | "drag_and_drop";
    x?: number;
    y?: number;
    endX?: number;
    endY?: number;
    selector?: string;
    text?: string;
    key?: string;
    modifiers?: string[];
    deltaX?: number;
    deltaY?: number;
    expectedOutcome?: ExpectedOutcome;
  }): Promise<CdpActionResult> {
    const parsedOutcome = options.expectedOutcome
      ? validateExpectedOutcomeInput(options.expectedOutcome)
      : undefined;
    if (options.action === "text_input" && options.text === undefined) {
      throw new NativeBridgeError("INVALID_ARGS", "text_input requires text.");
    }
    if (options.action === "key_press" && !options.key) {
      throw new NativeBridgeError("INVALID_ARGS", "key_press requires key.");
    }
    if (options.action === "drag_and_drop") {
      if (
        options.endX === undefined ||
        options.endY === undefined ||
        !Number.isFinite(options.endX) ||
        !Number.isFinite(options.endY)
      ) {
        throw new NativeBridgeError("INVALID_ARGS", "drag_and_drop requires finite endX and endY.");
      }
    }
    const session = this.getSession(options.sessionId);
    return this.withSessionLock(session, async () => {
      const { tabId, conn } = await this.getConnection(session, options.tabId);
      if (
        options.selector &&
        (options.action === "click" ||
          options.action === "double_click" ||
          options.action === "text_input" ||
          options.action === "scroll" ||
          options.action === "drag_and_drop")
      ) {
        await this.resolvePoint(conn, options.x, options.y, options.selector);
      }
      const pre = await this.readFingerprint(conn, options.selector);
      const preSatisfied = parsedOutcome
        ? await this.evaluateExpectedCondition(conn, parsedOutcome.condition)
        : undefined;

    switch (options.action) {
      case "click": {
        const pt = await this.resolvePoint(conn, options.x, options.y, options.selector);
        await conn.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: pt.x,
          y: pt.y,
          button: "left",
          clickCount: 1,
        });
        await conn.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: pt.x,
          y: pt.y,
          button: "left",
          clickCount: 1,
        });
        break;
      }
      case "double_click": {
        const pt = await this.resolvePoint(conn, options.x, options.y, options.selector);
        for (const clickCount of [1, 2]) {
          await conn.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount,
          });
          await conn.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount,
          });
        }
        break;
      }
      case "text_input": {
        if (options.text === undefined) {
          throw new NativeBridgeError("INVALID_ARGS", "text_input requires text.");
        }
        if (options.x !== undefined && options.y !== undefined || options.selector) {
          const pt = await this.resolvePoint(conn, options.x, options.y, options.selector);
          await conn.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount: 1,
          });
          await conn.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pt.x,
            y: pt.y,
            button: "left",
            clickCount: 1,
          });
        }
        await conn.send("Input.insertText", { text: options.text });
        break;
      }
      case "key_press": {
        if (!options.key) {
          throw new NativeBridgeError("INVALID_ARGS", "key_press requires key.");
        }
        const lower = options.key.toLowerCase();
        const mapped = CDP_KEY_CODES[lower] ?? {
          key: options.key,
          code: lower.length === 1 && lower >= "a" && lower <= "z" ? `Key${lower.toUpperCase()}` : options.key,
          keyCode: lower.length === 1 ? lower.toUpperCase().charCodeAt(0) : 0,
        };
        let modMask = 0;
        for (const m of options.modifiers ?? []) {
          modMask |= CDP_MODIFIER_BITS[m.toLowerCase()] ?? 0;
        }
        await conn.send("Input.dispatchKeyEvent", {
          type: "keyDown",
          modifiers: modMask,
          key: mapped.key,
          code: mapped.code,
          windowsVirtualKeyCode: mapped.keyCode,
        });
        await conn.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          modifiers: modMask,
          key: mapped.key,
          code: mapped.code,
          windowsVirtualKeyCode: mapped.keyCode,
        });
        break;
      }
      case "scroll": {
        const pt =
          options.selector || (options.x !== undefined && options.y !== undefined)
            ? await this.resolvePoint(conn, options.x, options.y, options.selector)
            : { x: 100, y: 100 };
        await conn.send("Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x: pt.x,
          y: pt.y,
          deltaX: options.deltaX ?? 0,
          deltaY: options.deltaY ?? 120,
        });
        break;
      }
      case "drag_and_drop": {
        const pt = await this.resolvePoint(conn, options.x, options.y, options.selector);
        if (options.endX === undefined || options.endY === undefined) {
          throw new NativeBridgeError("INVALID_ARGS", "drag_and_drop requires endX and endY.");
        }
        await conn.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: pt.x,
          y: pt.y,
          button: "left",
          clickCount: 1,
        });
        await conn.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: options.endX,
          y: options.endY,
          button: "left",
        });
        await conn.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: options.endX,
          y: options.endY,
          button: "left",
          clickCount: 1,
        });
        break;
      }
    }

    await sleep(options.action === "scroll" ? 100 : 40);
    const post = await this.readFingerprint(conn, options.selector);
    const changedFields: string[] = [];

    if (options.action === "scroll") {
      if (
        post.scrollX !== pre.scrollX ||
        post.scrollY !== pre.scrollY ||
        post.selectorScrollTop !== pre.selectorScrollTop ||
        post.selectorScrollLeft !== pre.selectorScrollLeft
      ) {
        changedFields.push("scroll");
      }
    } else if (options.action === "text_input") {
      if (post.selectorValue !== pre.selectorValue) changedFields.push("selectorValue");
      if (post.activeValue !== pre.activeValue) changedFields.push("activeValue");
      if (post.title !== pre.title) changedFields.push("title");
    } else {
      if (post.url !== pre.url) changedFields.push("url");
      if (post.title !== pre.title) changedFields.push("title");
      if (
        post.scrollX !== pre.scrollX ||
        post.scrollY !== pre.scrollY ||
        post.selectorScrollTop !== pre.selectorScrollTop ||
        post.selectorScrollLeft !== pre.selectorScrollLeft
      ) {
        changedFields.push("scroll");
      }
      if (post.activeTag !== pre.activeTag && post.activeTag !== "body") changedFields.push("activeElement");
      if (post.activeValue !== pre.activeValue) changedFields.push("activeValue");
      if (post.selectorValue !== pre.selectorValue) changedFields.push("selectorValue");
    }

    if (parsedOutcome) {
      const outcomeResult = await this.verifyExpectedOutcome(conn, parsedOutcome, preSatisfied ?? false);
      const verified = outcomeResult.status === "passed";
      return {
        ok: true,
        sessionId: session.sessionId,
        tabId,
        action: options.action,
        resultCode: verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED",
        verified,
        verificationStatus: outcomeResult.status,
        expectedOutcome: outcomeResult,
        details: {
          url: post.url,
          title: post.title,
          changedFields,
          ...(pre.isPasswordField || post.isPasswordField ? { isPasswordField: true } : {}),
        },
      };
    }

    const verified = changedFields.length > 0;
    return {
      ok: true,
      sessionId: session.sessionId,
      tabId,
      action: options.action,
      resultCode: verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED",
      verified,
      details: {
        url: post.url,
        title: post.title,
        changedFields,
        ...(pre.isPasswordField || post.isPasswordField ? { isPasswordField: true } : {}),
      },
    };
    });
  }
}
