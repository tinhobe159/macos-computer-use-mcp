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
import type { ReceiptExpectedOutcomeEvidence, VerificationStatus } from "./receipt.js";
import { type ExpectedOutcome, type ExpectedOutcomeCondition, ExpectedOutcomeSchema } from "./schemas.js";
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

export interface CdpElementInfo {
  elementId: string;
  tag: string;
  role: string;
  label: string;
  value?: string;
  selector?: string;
  bounds: { x: number; y: number; width: number; height: number };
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

  async observe(options: { sessionId?: string; tabId?: string; maxElements?: number } = {}) {
    const session = this.getSession(options.sessionId);
    const { tabId, conn } = await this.getConnection(session, options.tabId);
    const maxElements = options.maxElements ?? 100;
    const evalRes = await conn.send<{
      result?: { value?: { url: string; title: string; elements: CdpElementInfo[] } };
    }>("Runtime.evaluate", {
      expression: `(() => {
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

        const buildUniqueSelector = (el) => {
          if (el.id) {
            const idSel = '#' + CSS.escape(el.id);
            if (isUniqueSelector(idSel, el)) return idSel;
          }

          const elTag = CSS.escape(el.tagName.toLowerCase());
          for (const attr of RELIABLE_ATTRS) {
            const val = el.getAttribute(attr);
            if (val && val.length > 0 && val.length <= 120) {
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
                if (val && val.length > 0 && val.length <= 120) {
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

        const nodes = Array.from(document.querySelectorAll('a, button, input, textarea, select, [role="button"], [tabindex]'));
        const out = [];
        for (let i = 0; i < nodes.length && out.length < ${maxElements}; i++) {
          const el = nodes[i];
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          const tag = el.tagName.toLowerCase();
          const sel = buildUniqueSelector(el);
          out.push({
            elementId: 'dom_' + (out.length + 1),
            tag,
            role: el.getAttribute('role') || tag,
            label: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || '').trim().slice(0, 80),
            ...(typeof el.value === 'string' && el.value.length > 0 ? { value: el.value.slice(0, 120) } : {}),
            ...(sel ? { selector: sel } : {}),
            bounds: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }
          });
        }
        return { url: location.href, title: document.title, elements: out };
      })()`,
      returnByValue: true,
    });
    const data = evalRes.result?.value ?? { url: "", title: "", elements: [] };
    return {
      ok: true as const,
      sessionId: session.sessionId,
      tabId,
      url: data.url,
      title: data.title,
      totalElements: data.elements.length,
      elements: data.elements,
    };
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
