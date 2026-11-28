import { NativeBridgeError } from "./native-bridge.js";
import type { ActionResultCode } from "./security.js";

export type ReceiptBackend = "ax" | "cdp" | "foreground";

export type ExecutionStatus = "dispatched" | "blocked" | "failed" | "unknown";

export type VerificationStatus = "passed" | "failed" | "inconclusive" | "not_run";

export interface ReceiptTarget {
  windowId?: number;
  snapshotId?: string;
  elementId?: string;
  role?: string;
  label?: string;
  sessionId?: string;
  tabId?: string;
  selector?: string;
  url?: string;
  x?: number;
  y?: number;
  appName?: string;
  bundleId?: string;
}

export interface ReceiptExpectedOutcomeEvidence {
  type: string;
  mode: "final_state" | "state_transition";
  status: VerificationStatus;
  preSatisfied?: boolean;
  postSatisfied?: boolean;
  attempts: number;
  durationMs: number;
  reason?: string;
}

export interface ReceiptEvidence {
  method?: string;
  valueMatched?: boolean;
  changedFields?: string[];
  url?: string;
  title?: string;
  activeApp?: string;
  expectedOutcome?: ReceiptExpectedOutcomeEvidence;
  errorCode?: string;
  note?: string;
}

export interface UnifiedActionReceipt {
  actionId: string;
  backend: ReceiptBackend;
  action: string;
  target: ReceiptTarget;
  executionStatus: ExecutionStatus;
  verificationStatus: VerificationStatus;
  resultCode: ActionResultCode | string;
  verified: boolean;
  durationMs: number;
  evidence: ReceiptEvidence;
  safeToRetry: boolean;
  retryGuidance?: string;
}

let actionCounter = 0;

export function nextActionId(backend: ReceiptBackend): string {
  actionCounter += 1;
  return `act_${backend}_${actionCounter}_${Date.now()}`;
}

const SENSITIVE_FIELD_RE = /(password|passwd|pwd|secret|token|api[_-]?key|passphrase|pin|otp|credential|auth)/i;

export function isSensitiveTarget(target?: ReceiptTarget): boolean {
  if (!target) return false;
  if (target.role === "AXSecureTextField") return true;
  const fields = [target.label, target.selector, target.elementId].filter(
    (v): v is string => typeof v === "string" && v.length > 0
  );
  return fields.some((v) => SENSITIVE_FIELD_RE.test(v));
}

/**
 * Redacts known secret values, Bearer tokens, URL credentials, and sensitive query/key-value pairs.
 */
export function redactSensitiveText(input: string, extraSecrets: string[] = []): string {
  let out = input;

  for (const secret of extraSecrets) {
    if (secret && secret.length > 0) {
      out = out.split(secret).join("[REDACTED]");
    }
  }

  // URL userinfo: https://user:pass@host -> https://user:[REDACTED]@host
  out = out.replace(/(https?:\/\/[^:/@\s]+:)([^@\s]+)(@)/gi, "$1[REDACTED]$3");

  // Sensitive URL query params: ?token=abc&password=xyz -> ?token=[REDACTED]&password=[REDACTED]
  out = out.replace(
    /([?&](?:password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|secret|client_secret|auth|code)=)([^&#\s]+)/gi,
    "$1[REDACTED]"
  );

  // Bearer tokens
  out = out.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, "$1[REDACTED]");

  // Key=value or Key: value patterns
  out = out.replace(
    /\b(password|passwd|pwd|secret|token|api_key|apikey|passphrase|credential)\s*([=:])\s*([^\s,;'"`]+)/gi,
    "$1$2[REDACTED]"
  );

  return out;
}

export function sanitizeTarget(target: ReceiptTarget, extraSecrets: string[] = []): ReceiptTarget {
  const sanitized: ReceiptTarget = { ...target };
  if (sanitized.url !== undefined) {
    sanitized.url = redactSensitiveText(sanitized.url, extraSecrets);
  }
  if (sanitized.label !== undefined) {
    sanitized.label = redactSensitiveText(sanitized.label, extraSecrets);
  }
  if (sanitized.selector !== undefined) {
    sanitized.selector = redactSensitiveText(sanitized.selector, extraSecrets);
  }
  return sanitized;
}

export function sanitizeEvidence(
  evidence: ReceiptEvidence,
  _sensitiveTarget: boolean,
  extraSecrets: string[] = []
): ReceiptEvidence {
  const sanitized: ReceiptEvidence = { ...evidence };
  if (sanitized.url !== undefined) {
    sanitized.url = redactSensitiveText(sanitized.url, extraSecrets);
  }
  if (sanitized.title !== undefined) {
    sanitized.title = redactSensitiveText(sanitized.title, extraSecrets);
  }
  if (sanitized.note !== undefined) {
    sanitized.note = redactSensitiveText(sanitized.note, extraSecrets);
  }
  if (sanitized.expectedOutcome?.reason !== undefined) {
    sanitized.expectedOutcome = {
      ...sanitized.expectedOutcome,
      reason: redactSensitiveText(sanitized.expectedOutcome.reason, extraSecrets),
    };
  }
  return sanitized;
}

const BLOCKED_ERROR_CODES = new Set([
  "ALLOWLIST_EMPTY",
  "SENSITIVE_APP_BLOCKED",
  "APP_NOT_ALLOWLISTED",
  "FOREGROUND_PERMISSION_REQUIRED",
  "BACKGROUND_INPUT_UNSUPPORTED",
  "SECURITY_VIOLATION",
  "USER_INTERFERENCE_DETECTED",
  "SCREEN_RECORDING_DENIED",
  "ACCESSIBILITY_DENIED",
  "OUT_OF_BOUNDS",
  "OCCLUDED_WINDOW",
  "WINDOW_NOT_FRONTMOST",
  "INVALID_ARGS",
  "STALE_SNAPSHOT",
  "STALE_TARGET",
  "AMBIGUOUS_TARGET",
  "ELEMENT_NOT_FOUND",
  "CDP_NO_SESSION",
  "CDP_BROWSER_NOT_FOUND",
  "AX_ACTION_UNSUPPORTED",
]);

const UNKNOWN_EXECUTION_ERROR_CODES = new Set([
  "TIMEOUT",
  "CDP_TIMEOUT",
  "CDP_DISCONNECTED",
  "CDP_BROWSER_CRASHED",
  "BRIDGE_CRASHED",
  "BRIDGE_EXEC_FAILED",
  "CANCELLED",
  "CDP_ERROR",
  "INTERNAL_ERROR",
]);

export type ExecutionPhase = "pre_dispatch" | "in_flight" | "post_dispatch";

export function classifyErrorExecutionStatus(
  code: string,
  message?: string,
  phase?: ExecutionPhase
): ExecutionStatus {
  if (code === "USER_INTERFERENCE_DETECTED") {
    if (message && /during background|state changed during/i.test(message)) {
      return "dispatched";
    }
    return "blocked";
  }
  if (BLOCKED_ERROR_CODES.has(code)) {
    return "blocked";
  }
  if (phase === "pre_dispatch") {
    return "failed";
  }
  if (phase === "post_dispatch") {
    return "dispatched";
  }
  if (UNKNOWN_EXECUTION_ERROR_CODES.has(code)) {
    return "unknown";
  }
  return "failed";
}

export function buildActionReceipt<T extends object>(options: {
  backend: ReceiptBackend;
  action: string;
  target: ReceiptTarget;
  startedAtMs: number;
  executionStatus: ExecutionStatus;
  verificationStatus: VerificationStatus;
  resultCode: ActionResultCode | string;
  evidence?: ReceiptEvidence;
  extraSecrets?: string[];
  sensitiveOverride?: boolean;
  legacyPayload?: T;
}): T & UnifiedActionReceipt {
  const sensitive = Boolean(options.sensitiveOverride) || isSensitiveTarget(options.target);
  const secrets = options.extraSecrets ?? [];
  const durationMs = Math.max(0, Date.now() - options.startedAtMs);
  const verified = options.verificationStatus === "passed";
  const target = sanitizeTarget(options.target, secrets);
  const evidence = sanitizeEvidence(options.evidence ?? {}, sensitive, secrets);
  // Advisory metadata only: never mark unknown, dispatched, failed, or blocked actions as automatically retryable.
  const safeToRetry = false;

  const baseLegacy = { ...(options.legacyPayload ?? ({} as T)) } as Record<string, unknown>;
  if (typeof baseLegacy.readBackValue === "string") {
    baseLegacy.readBackValue = sensitive ? "[REDACTED]" : redactSensitiveText(baseLegacy.readBackValue, secrets);
  }
  if (typeof baseLegacy.url === "string") {
    baseLegacy.url = redactSensitiveText(baseLegacy.url, secrets);
  }
  if (typeof baseLegacy.title === "string") {
    baseLegacy.title = redactSensitiveText(baseLegacy.title, secrets);
  }
  if (baseLegacy.details && typeof baseLegacy.details === "object") {
    const details = { ...(baseLegacy.details as Record<string, unknown>) };
    if (typeof details.url === "string") details.url = redactSensitiveText(details.url, secrets);
    if (typeof details.title === "string") details.title = redactSensitiveText(details.title, secrets);
    baseLegacy.details = details;
  }

  return {
    ...(baseLegacy as T),
    actionId: nextActionId(options.backend),
    backend: options.backend,
    action: options.action,
    target,
    executionStatus: options.executionStatus,
    verificationStatus: options.verificationStatus,
    resultCode: options.resultCode,
    verified,
    durationMs,
    evidence,
    safeToRetry,
    ...(options.executionStatus === "unknown"
      ? {
          retryGuidance:
            "Execution outcome is unknown; do not blind-retry. Re-observe UI/DOM state before taking further action.",
        }
      : {}),
  };
}

export function buildActionErrorReceipt(options: {
  backend: ReceiptBackend;
  action: string;
  target: ReceiptTarget;
  startedAtMs: number;
  error: unknown;
  phase?: ExecutionPhase;
  extraSecrets?: string[];
}): UnifiedActionReceipt & { ok: false; status: "failed"; code: string; error: string } {
  const secrets = options.extraSecrets ?? [];
  const code = options.error instanceof NativeBridgeError ? options.error.code : "INTERNAL_ERROR";
  const rawMessage = options.error instanceof Error ? options.error.message : String(options.error);
  const error = redactSensitiveText(rawMessage, secrets);
  const executionStatus = classifyErrorExecutionStatus(code, rawMessage, options.phase);
  const verificationStatus: VerificationStatus =
    executionStatus === "unknown" || executionStatus === "dispatched"
      ? "inconclusive"
      : executionStatus === "blocked" || options.phase === "pre_dispatch" || code === "BRIDGE_NOT_BUILT"
        ? "not_run"
        : "failed";

  const receipt = buildActionReceipt({
    backend: options.backend,
    action: options.action,
    target: options.target,
    startedAtMs: options.startedAtMs,
    executionStatus,
    verificationStatus,
    resultCode: code,
    evidence: {
      errorCode: code,
      note: error,
    },
    extraSecrets: secrets,
  });

  return {
    ...receipt,
    ok: false,
    status: "failed",
    code,
    error,
  };
}
