import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

struct WindowInfo: Codable {
    let windowId: UInt32
    let pid: Int32
    let appName: String
    let bundleId: String
    let title: String
    let layer: Int
    let isOnScreen: Bool
    let isFrontmost: Bool
    let bounds: WindowBounds
}

struct WindowBounds: Codable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct BridgeError: Error {
    let code: String
    let message: String
}

enum InputMode: String {
    case backgroundStrict = "background_strict"
    case backgroundCompatible = "background_compatible"
    case foreground = "foreground"
}

enum MacosControlConfig {
    static func resolveTrustedInputMode() -> InputMode {
        let raw = (ProcessInfo.processInfo.environment["MACOS_CONTROL_INPUT_MODE"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if raw.isEmpty || raw == InputMode.backgroundStrict.rawValue {
            return .backgroundStrict
        }
        if raw == InputMode.backgroundCompatible.rawValue {
            return .backgroundCompatible
        }
        if raw == InputMode.foreground.rawValue {
            return .foreground
        }
        return .backgroundStrict
    }

    @discardableResult
    static func enforceInputPolicy(
        requiresForeground: Bool,
        requestedMode: String?,
        coordFallback: Bool,
        unsupportedInBackground: Bool = false
    ) throws -> InputMode {
        let trustedMode = resolveTrustedInputMode()
        if let req = requestedMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !req.isEmpty,
           req != trustedMode.rawValue {
            if req == InputMode.foreground.rawValue {
                throw BridgeError(
                    code: "FOREGROUND_PERMISSION_REQUIRED",
                    message: "Cannot elevate to 'foreground' mode via CLI/tool arguments. Set MACOS_CONTROL_INPUT_MODE=foreground in trusted environment."
                )
            }
            throw BridgeError(
                code: "BACKGROUND_INPUT_UNSUPPORTED",
                message: "Requested inputMode '\(req)' does not match trusted mode '\(trustedMode.rawValue)'."
            )
        }

        if trustedMode == .backgroundCompatible {
            throw BridgeError(
                code: "BACKGROUND_INPUT_UNSUPPORTED",
                message: "Input mode 'background_compatible' is reserved in P0 and has no background pixel/SkyLight backend enabled."
            )
        }

        if trustedMode == .backgroundStrict {
            if coordFallback {
                throw BridgeError(
                    code: "FOREGROUND_PERMISSION_REQUIRED",
                    message: "coordinateFallback is forbidden in 'background_strict' mode. Set MACOS_CONTROL_INPUT_MODE=foreground."
                )
            }
            if requiresForeground {
                throw BridgeError(
                    code: unsupportedInBackground ? "BACKGROUND_INPUT_UNSUPPORTED" : "FOREGROUND_PERMISSION_REQUIRED",
                    message: unsupportedInBackground
                        ? "This action requires global HID/clipboard or foreground input, which is unsupported in 'background_strict' mode."
                        : "Foreground focus requires trusted configuration MACOS_CONTROL_INPUT_MODE=foreground."
                )
            }
        }

        return trustedMode
    }
    static let blockedAppNames: Set<String> = [
        "terminal",
        "iterm2",
        "iterm",
        "warp",
        "alacritty",
        "kitty",
        "ghostty",
        "wezterm",
        "hyper",
        "keychain access",
        "system settings",
        "system preferences"
    ]

    static let blockedBundleIds: Set<String> = [
        "com.apple.terminal",
        "com.googlecode.iterm2",
        "dev.warp.warp-stable",
        "org.alacritty",
        "net.kovidgoyal.kitty",
        "com.mitchellh.ghostty",
        "com.github.wez.wezterm",
        "co.zeit.hyper",
        "com.apple.keychainaccess",
        "com.apple.systempreferences"
    ]

    static func parseAllowlist() -> Set<String> {
        let raw = ProcessInfo.processInfo.environment["MACOS_CONTROL_ALLOWLIST"] ?? ""
        let entries = raw
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            .filter { !$0.isEmpty }
        return Set(entries)
    }

    static func isBlocked(appName: String, bundleId: String) -> Bool {
        let nameLower = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let bundleLower = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return blockedAppNames.contains(nameLower) || blockedBundleIds.contains(bundleLower)
    }

    static func isAllowed(appName: String, bundleId: String, allowlist: Set<String>) -> Bool {
        if allowlist.isEmpty {
            return false
        }
        if isBlocked(appName: appName, bundleId: bundleId) {
            return false
        }
        let nameLower = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let bundleLower = bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return allowlist.contains(nameLower) || (!bundleLower.isEmpty && allowlist.contains(bundleLower))
    }

    static func validateAppAccess(appName: String, bundleId: String, context: String) throws {
        let allowlist = parseAllowlist()
        if allowlist.isEmpty {
            throw BridgeError(
                code: "ALLOWLIST_EMPTY",
                message: "MACOS_CONTROL_ALLOWLIST is empty or not set. All macOS control actions are denied by default."
            )
        }
        if isBlocked(appName: appName, bundleId: bundleId) {
            throw BridgeError(
                code: "SENSITIVE_APP_BLOCKED",
                message: "Access denied for sensitive app '\(appName)' (\(bundleId)) during \(context)."
            )
        }
        if !isAllowed(appName: appName, bundleId: bundleId, allowlist: allowlist) {
            throw BridgeError(
                code: "APP_NOT_ALLOWLISTED",
                message: "App '\(appName)' (\(bundleId)) is not in MACOS_CONTROL_ALLOWLIST during \(context)."
            )
        }
    }
}

@main
struct MacosControlBridge {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        guard let command = args.first else {
            fail(code: "INVALID_ARGS", message: "Missing command. Expected: windows | capture | focus | mouse | keyboard")
            return
        }

        let rest = Array(args.dropFirst())
        do {
            switch command {
            case "windows":
                try handleWindows()
            case "capture":
                try await handleCapture(args: rest)
            case "focus":
                try handleFocus(args: rest)
            case "mouse":
                try handleMouse(args: rest)
            case "keyboard":
                try handleKeyboard(args: rest)
            case "observe":
                try handleObserve(args: rest)
            case "ax-action":
                try handleAXAction(args: rest)
            default:
                throw BridgeError(code: "UNKNOWN_COMMAND", message: "Unknown command: \(command)")
            }
        } catch let err as BridgeError {
            fail(code: err.code, message: err.message)
        } catch {
            fail(code: "UNEXPECTED_ERROR", message: error.localizedDescription)
        }
    }

    // MARK: - Helpers

    static func parseFlags(_ args: [String]) -> [String: String] {
        var flags: [String: String] = [:]
        var i = 0
        while i < args.count {
            let arg = args[i]
            if arg.hasPrefix("--") {
                let key = String(arg.dropFirst(2))
                if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                    flags[key] = args[i + 1]
                    i += 2
                    continue
                } else {
                    flags[key] = "true"
                }
            }
            i += 1
        }
        return flags
    }

    static func emitJSON<T: Encodable>(_ value: T) throws {
        let encoder = JSONEncoder()
        let data = try encoder.encode(value)
        if let str = String(data: data, encoding: .utf8) {
            print(str)
        }
    }

    static func fail(code: String, message: String) {
        struct ErrorPayload: Encodable {
            let ok = false
            let code: String
            let error: String
        }
        let encoder = JSONEncoder()
        if let data = try? encoder.encode(ErrorPayload(code: code, error: message)),
           let str = String(data: data, encoding: .utf8) {
            FileHandle.standardError.write(Data((str + "\n").utf8))
        } else {
            FileHandle.standardError.write(Data("{\"ok\":false,\"code\":\"\(code)\",\"error\":\"\(message)\"}\n".utf8))
        }
        Foundation.exit(1)
    }

    static func listAllOnScreenWindows() -> [WindowInfo] {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return []
        }

        let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        var appCache: [Int32: NSRunningApplication] = [:]
        var results: [WindowInfo] = []

        for entry in rawList {
            guard
                let windowId = entry[kCGWindowNumber as String] as? UInt32,
                let pid = entry[kCGWindowOwnerPID as String] as? Int32,
                let layer = entry[kCGWindowLayer as String] as? Int,
                layer == 0,
                let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
                let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                rect.width > 1,
                rect.height > 1
            else {
                continue
            }

            let runningApp: NSRunningApplication?
            if let cached = appCache[pid] {
                runningApp = cached
            } else {
                let app = NSRunningApplication(processIdentifier: pid)
                appCache[pid] = app
                runningApp = app
            }

            let ownerName = (entry[kCGWindowOwnerName as String] as? String)
                ?? runningApp?.localizedName
                ?? "Unknown"
            let bundleId = runningApp?.bundleIdentifier ?? ""
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? true

            results.append(WindowInfo(
                windowId: windowId,
                pid: pid,
                appName: ownerName,
                bundleId: bundleId,
                title: title,
                layer: layer,
                isOnScreen: isOnScreen,
                isFrontmost: frontmostPid == pid,
                bounds: WindowBounds(
                    x: Double(rect.origin.x),
                    y: Double(rect.origin.y),
                    width: Double(rect.size.width),
                    height: Double(rect.size.height)
                )
            ))
        }

        return results
    }

    static func findWindow(byId windowId: UInt32) throws -> WindowInfo {
        let windows = listAllOnScreenWindows()
        guard let match = windows.first(where: { $0.windowId == windowId }) else {
            throw BridgeError(
                code: "WINDOW_NOT_FOUND",
                message: "No visible window found with windowId \(windowId)."
            )
        }
        return match
    }

    /// Verifies that `expectedWindowId` is the topmost on-screen window at `point`
    /// in front-to-back CGWindowList z-order. Rejects if occluded or undetermined.
    static func verifyWindowTopmostAt(point: CGPoint, expectedWindowId: UInt32) throws {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            throw BridgeError(
                code: "WINDOW_OCCLUDED",
                message: "Could not query window z-order to verify topmost window at (\(point.x), \(point.y))."
            )
        }

        for entry in rawList {
            guard
                let winId = entry[kCGWindowNumber as String] as? UInt32,
                let layer = entry[kCGWindowLayer as String] as? Int,
                let boundsDict = entry[kCGWindowBounds as String] as? [String: Any],
                let rect = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                rect.width > 1,
                rect.height > 1
            else {
                continue
            }

            let owner = (entry[kCGWindowOwnerName as String] as? String) ?? ""
            // Skip cursor / Window Server overlay at extreme system layer
            if owner == "Window Server" || layer >= 1000 {
                continue
            }
            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            if alpha <= 0.01 {
                continue
            }
            let isOnScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? true
            if !isOnScreen {
                continue
            }

            if rect.contains(point) {
                if winId == expectedWindowId {
                    return
                }
                throw BridgeError(
                    code: "WINDOW_OCCLUDED",
                    message: "Target window \(expectedWindowId) is occluded at (\(point.x), \(point.y)) by window \(winId) ('\(owner)', layer \(layer))."
                )
            }
        }

        throw BridgeError(
            code: "WINDOW_OCCLUDED",
            message: "No window found at (\(point.x), \(point.y)); cannot verify target window \(expectedWindowId) is topmost."
        )
    }

    static func axWindowPosition(_ element: AXUIElement) -> CGPoint? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &value) == .success,
              let axVal = value,
              CFGetTypeID(axVal) == AXValueGetTypeID() else {
            return nil
        }
        var point = CGPoint.zero
        return AXValueGetValue(axVal as! AXValue, .cgPoint, &point) ? point : nil
    }

    static func axWindowSize(_ element: AXUIElement) -> CGSize? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &value) == .success,
              let axVal = value,
              CFGetTypeID(axVal) == AXValueGetTypeID() else {
            return nil
        }
        var size = CGSize.zero
        return AXValueGetValue(axVal as! AXValue, .cgSize, &size) ? size : nil
    }

    static func axWindowTitle(_ element: AXUIElement) -> String {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &value) == .success,
              let title = value as? String else {
            return ""
        }
        return title
    }

    static func axWindowMatches(_ element: AXUIElement, target: WindowInfo) -> Bool {
        guard let pos = axWindowPosition(element), let size = axWindowSize(element) else {
            return false
        }
        let boundsMatch =
            abs(Double(pos.x) - target.bounds.x) <= 2.0 &&
            abs(Double(pos.y) - target.bounds.y) <= 2.0 &&
            abs(Double(size.width) - target.bounds.width) <= 2.0 &&
            abs(Double(size.height) - target.bounds.height) <= 2.0
        if !boundsMatch {
            return false
        }
        if !target.title.isEmpty {
            let axTitle = axWindowTitle(element)
            if !axTitle.isEmpty && axTitle != target.title {
                return false
            }
        }
        return true
    }

    static func findAXWindow(pid: Int32, target: WindowInfo) throws -> AXUIElement? {
        let appElement = AXUIElementCreateApplication(pid)
        var windowsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
              let axWindows = windowsRef as? [AXUIElement],
              !axWindows.isEmpty else {
            return nil
        }
        let exactMatches = axWindows.filter { axWindowMatches($0, target: target) }
        if exactMatches.count > 1 {
            throw BridgeError(
                code: "AMBIGUOUS_WINDOW",
                message: "Multiple AX windows (\(exactMatches.count)) match windowId \(target.windowId) ('\(target.title)') with identical title and bounds; refusing to guess target window."
            )
        }
        if let exact = exactMatches.first {
            return exact
        }
        // Fallback: match bounds only if title changed between list_windows and action
        let boundsMatches = axWindows.filter { el in
            guard let pos = axWindowPosition(el), let size = axWindowSize(el) else { return false }
            return abs(Double(pos.x) - target.bounds.x) <= 2.0 &&
                abs(Double(pos.y) - target.bounds.y) <= 2.0 &&
                abs(Double(size.width) - target.bounds.width) <= 2.0 &&
                abs(Double(size.height) - target.bounds.height) <= 2.0
        }
        if boundsMatches.count > 1 {
            throw BridgeError(
                code: "AMBIGUOUS_WINDOW",
                message: "Multiple AX windows (\(boundsMatches.count)) match bounds of windowId \(target.windowId); refusing to guess target window."
            )
        }
        return boundsMatches.first
    }

    static func captureFocusState() -> (pid: Int32, focusedWindowId: UInt32?, focusedAXWindow: AXUIElement?) {
        let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
        guard pid > 0 else {
            return (-1, nil, nil)
        }
        let focusedWin = currentFocusedAXWindow(pid: pid)
        var focusedWinId: UInt32? = nil
        if let fw = focusedWin {
            let allWindows = listAllOnScreenWindows()
            focusedWinId = allWindows.first(where: { $0.pid == pid && axWindowMatches(fw, target: $0) })?.windowId
        }
        return (pid, focusedWinId, focusedWin)
    }

    static func currentFocusedAXWindow(pid: Int32) -> AXUIElement? {
        let appElement = AXUIElementCreateApplication(pid)
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
              let focused = focusedRef,
              CFGetTypeID(focused) == AXUIElementGetTypeID() else {
            return nil
        }
        return (focused as! AXUIElement)
    }

    static func raiseAndVerifyAXWindow(_ target: WindowInfo) throws {
        guard let targetAXWindow = try findAXWindow(pid: target.pid, target: target) else {
            // If the app exposes AX windows but none match target, fail safely.
            let appElement = AXUIElementCreateApplication(target.pid)
            var windowsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
               let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty {
                throw BridgeError(
                    code: "WINDOW_FOCUS_MISMATCH",
                    message: "Could not locate AX window matching windowId \(target.windowId) ('\(target.title)')."
                )
            }
            return
        }

        if let focused = currentFocusedAXWindow(pid: target.pid), CFEqual(focused, targetAXWindow) {
            return
        }

        AXUIElementPerformAction(targetAXWindow, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(targetAXWindow, kAXMainAttribute as CFString, kCFBooleanTrue)

        for _ in 0..<8 {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.03))
            if let focused = currentFocusedAXWindow(pid: target.pid), CFEqual(focused, targetAXWindow) {
                return
            }
        }

        throw BridgeError(
            code: "WINDOW_FOCUS_MISMATCH",
            message: "Target window \(target.windowId) ('\(target.title)') did not become the focused window."
        )
    }

    /// Ensures the frontmost active application is allowlisted and not sensitive.
    /// When `expectedWindow` is provided, automatically activates the target app,
    /// raises the specific window via AXRaise, and verifies focused window ownership.
    static func requireFrontmostAllowedApp(expectedWindow: WindowInfo?) throws -> NSRunningApplication {
        if let expected = expectedWindow {
            try MacosControlConfig.validateAppAccess(
                appName: expected.appName,
                bundleId: expected.bundleId,
                context: "auto-focus target window"
            )
            let currentFrontmost = NSWorkspace.shared.frontmostApplication
            if currentFrontmost?.processIdentifier != expected.pid {
                guard let targetApp = NSRunningApplication(processIdentifier: expected.pid) else {
                    throw BridgeError(
                        code: "APP_NOT_RUNNING",
                        message: "Target application '\(expected.appName)' (pid \(expected.pid)) is not running."
                    )
                }
                _ = targetApp.activate(options: [])
                // Spin RunLoop briefly so NSWorkspace frontmostApplication updates properly
                for i in 0..<10 {
                    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
                    if NSWorkspace.shared.frontmostApplication?.processIdentifier == expected.pid {
                        break
                    }
                    // On macOS 14+, cooperative activate() from a CLI process can be ignored;
                    // retry via NSWorkspace.openApplication(activates: true) as sanctioned fallback.
                    if i == 3, let bundleURL = targetApp.bundleURL {
                        let openConfig = NSWorkspace.OpenConfiguration()
                        openConfig.activates = true
                        NSWorkspace.shared.openApplication(at: bundleURL, configuration: openConfig, completionHandler: nil)
                    }
                }
            }
        }

        guard let frontmost = NSWorkspace.shared.frontmostApplication else {
            throw BridgeError(
                code: "NO_ACTIVE_APP",
                message: "Could not determine the frontmost active application."
            )
        }
        let appName = frontmost.localizedName ?? "Unknown"
        let bundleId = frontmost.bundleIdentifier ?? ""
        try MacosControlConfig.validateAppAccess(
            appName: appName,
            bundleId: bundleId,
            context: "active frontmost app check"
        )

        if let expected = expectedWindow {
            if frontmost.processIdentifier != expected.pid {
                throw BridgeError(
                    code: "TARGET_NOT_ACTIVE",
                    message: "Target window \(expected.windowId) belongs to '\(expected.appName)', but frontmost active app is '\(appName)'."
                )
            }
            try raiseAndVerifyAXWindow(expected)
        }
        return frontmost
    }

    static func requireAccessibilityPermission() throws {
        if !AXIsProcessTrusted() {
            throw BridgeError(
                code: "ACCESSIBILITY_DENIED",
                message: "macOS Accessibility permission is not granted. Enable it in System Settings > Privacy & Security > Accessibility for the host process running this MCP server."
            )
        }
    }

    static func requireScreenRecordingPermission() throws {
        if !CGPreflightScreenCaptureAccess() {
            throw BridgeError(
                code: "SCREEN_RECORDING_DENIED",
                message: "macOS Screen Recording permission is not granted. Enable it in System Settings > Privacy & Security > Screen Recording for the host process running this MCP server."
            )
        }
    }

    // MARK: - Commands

    static func handleWindows() throws {
        let allowlist = MacosControlConfig.parseAllowlist()
        if allowlist.isEmpty {
            throw BridgeError(
                code: "ALLOWLIST_EMPTY",
                message: "MACOS_CONTROL_ALLOWLIST is empty or not set. Configure at least one allowed app name or bundle ID."
            )
        }

        let windows = listAllOnScreenWindows().filter { win in
            MacosControlConfig.isAllowed(appName: win.appName, bundleId: win.bundleId, allowlist: allowlist)
        }

        struct Response: Encodable {
            let ok = true
            let windows: [WindowInfo]
        }
        try emitJSON(Response(windows: windows))
    }

    static func backingScaleFactor(for cgRect: CGRect) -> CGFloat {
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        let cocoaRect = CGRect(
            x: cgRect.origin.x,
            y: primaryHeight - cgRect.origin.y - cgRect.height,
            width: cgRect.width,
            height: cgRect.height
        )
        var bestScreen: NSScreen?
        var bestArea: CGFloat = 0
        for screen in NSScreen.screens {
            let intersection = screen.frame.intersection(cocoaRect)
            if !intersection.isNull {
                let area = intersection.width * intersection.height
                if area > bestArea {
                    bestArea = area
                    bestScreen = screen
                }
            }
        }
        return bestScreen?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
    }

    static func handleCapture(args: [String]) async throws {
        let flags = parseFlags(args)
        guard let idStr = flags["window-id"], let windowId = UInt32(idStr) else {
            throw BridgeError(code: "INVALID_ARGS", message: "Missing or invalid --window-id")
        }

        try requireScreenRecordingPermission()
        let window = try findWindow(byId: windowId)
        try MacosControlConfig.validateAppAccess(
            appName: window.appName,
            bundleId: window.bundleId,
            context: "capture_window"
        )

        let shareable = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let scWindow = shareable.windows.first(where: { $0.windowID == CGWindowID(windowId) }) else {
            throw BridgeError(
                code: "WINDOW_NOT_FOUND",
                message: "Window \(windowId) was not found in ScreenCaptureKit shareable content."
            )
        }

        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let config = SCStreamConfiguration()
        let scale = Int(backingScaleFactor(for: scWindow.frame))
        config.width = max(1, Int(scWindow.frame.width) * scale)
        config.height = max(1, Int(scWindow.frame.height) * scale)
        config.showsCursor = false
        config.scalesToFit = false

        let cgImage = try await SCScreenshotManager.captureImage(
            contentFilter: filter,
            configuration: config
        )

        let rep = NSBitmapImageRep(cgImage: cgImage)
        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            throw BridgeError(code: "CAPTURE_FAILED", message: "Failed to encode captured CGImage to PNG.")
        }

        struct Response: Encodable {
            let ok = true
            let windowId: UInt32
            let appName: String
            let bundleId: String
            let title: String
            let bounds: WindowBounds
            let scaleFactor: Double
            let imageWidth: Int
            let imageHeight: Int
            let coordinateUnit = "points"
            let mimeType = "image/png"
            let dataBase64: String
        }

        try emitJSON(Response(
            windowId: window.windowId,
            appName: window.appName,
            bundleId: window.bundleId,
            title: window.title,
            bounds: window.bounds,
            scaleFactor: Double(backingScaleFactor(for: scWindow.frame)),
            imageWidth: cgImage.width,
            imageHeight: cgImage.height,
            dataBase64: pngData.base64EncodedString()
        ))
    }

    static func handleFocus(args: [String]) throws {
        let flags = parseFlags(args)
        try MacosControlConfig.enforceInputPolicy(
            requiresForeground: true,
            requestedMode: flags["input-mode"],
            coordFallback: false
        )
        let allowlist = MacosControlConfig.parseAllowlist()
        if allowlist.isEmpty {
            throw BridgeError(
                code: "ALLOWLIST_EMPTY",
                message: "MACOS_CONTROL_ALLOWLIST is empty or not set."
            )
        }

        var targetApp: NSRunningApplication?
        var targetWindow: WindowInfo?

        if let idStr = flags["window-id"], let windowId = UInt32(idStr) {
            let window = try findWindow(byId: windowId)
            try MacosControlConfig.validateAppAccess(
                appName: window.appName,
                bundleId: window.bundleId,
                context: "focus_app"
            )
            targetWindow = window
            targetApp = NSRunningApplication(processIdentifier: window.pid)
        } else if let bundleId = flags["bundle-id"] {
            try MacosControlConfig.validateAppAccess(
                appName: bundleId,
                bundleId: bundleId,
                context: "focus_app"
            )
            targetApp = NSWorkspace.shared.runningApplications.first {
                ($0.bundleIdentifier ?? "").caseInsensitiveCompare(bundleId) == .orderedSame
            }
        } else if let appName = flags["app-name"] {
            try MacosControlConfig.validateAppAccess(
                appName: appName,
                bundleId: "",
                context: "focus_app"
            )
            targetApp = NSWorkspace.shared.runningApplications.first {
                ($0.localizedName ?? "").caseInsensitiveCompare(appName) == .orderedSame
            }
        } else {
            throw BridgeError(
                code: "INVALID_ARGS",
                message: "Provide one of --window-id, --bundle-id, or --app-name."
            )
        }

        guard let app = targetApp else {
            throw BridgeError(code: "APP_NOT_RUNNING", message: "Target application is not currently running.")
        }

        let resolvedName = app.localizedName ?? "Unknown"
        let resolvedBundle = app.bundleIdentifier ?? ""
        try MacosControlConfig.validateAppAccess(
            appName: resolvedName,
            bundleId: resolvedBundle,
            context: "focus_app"
        )

        let activated = app.activate(options: targetWindow != nil ? [] : [.activateAllWindows])
        for i in 0..<10 {
            RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
                break
            }
            if i == 3, let bundleURL = app.bundleURL {
                let openConfig = NSWorkspace.OpenConfiguration()
                openConfig.activates = true
                NSWorkspace.shared.openApplication(at: bundleURL, configuration: openConfig, completionHandler: nil)
            }
        }
        if let win = targetWindow, AXIsProcessTrusted() {
            try raiseAndVerifyAXWindow(win)
        }

        struct Response: Encodable {
            let ok = true
            let activated: Bool
            let pid: Int32
            let appName: String
            let bundleId: String
        }
        try emitJSON(Response(
            activated: activated,
            pid: app.processIdentifier,
            appName: resolvedName,
            bundleId: resolvedBundle
        ))
    }

    static func handleMouse(args: [String]) throws {
        let flags = parseFlags(args)
        try MacosControlConfig.enforceInputPolicy(
            requiresForeground: true,
            requestedMode: flags["input-mode"],
            coordFallback: false,
            unsupportedInBackground: true
        )
        guard let action = flags["action"] else {
            throw BridgeError(code: "INVALID_ARGS", message: "Missing --action")
        }

        try requireAccessibilityPermission()

        var expectedWindow: WindowInfo?
        if let idStr = flags["window-id"], let windowId = UInt32(idStr) {
            let win = try findWindow(byId: windowId)
            try MacosControlConfig.validateAppAccess(
                appName: win.appName,
                bundleId: win.bundleId,
                context: "mouse_action"
            )
            expectedWindow = win
        }

        let frontmost = try requireFrontmostAllowedApp(expectedWindow: expectedWindow)

        guard let rawXStr = flags["x"], let rawX = Double(rawXStr),
              let rawYStr = flags["y"], let rawY = Double(rawYStr) else {
            throw BridgeError(code: "INVALID_ARGS", message: "Missing or invalid --x and --y coordinates")
        }

        let coordSpace = (flags["coord-space"] ?? "screen").lowercased()
        let windowScale: Double = expectedWindow.map { win in
            Double(backingScaleFactor(for: CGRect(x: win.bounds.x, y: win.bounds.y, width: win.bounds.width, height: win.bounds.height)))
        } ?? 1.0

        var x = rawX
        var y = rawY
        if coordSpace == "window" || coordSpace == "image_pixels" {
            guard let win = expectedWindow else {
                throw BridgeError(code: "INVALID_ARGS", message: "--window-id is required when --coord-space is '\(coordSpace)'")
            }
            let ptX = coordSpace == "image_pixels" ? (rawX / windowScale) : rawX
            let ptY = coordSpace == "image_pixels" ? (rawY / windowScale) : rawY
            if ptX < 0 || ptX > win.bounds.width || ptY < 0 || ptY > win.bounds.height {
                throw BridgeError(
                    code: "OUT_OF_BOUNDS",
                    message: "Coordinates (\(ptX), \(ptY) pts) are outside window bounds (\(win.bounds.width)x\(win.bounds.height) pts)."
                )
            }
            x = win.bounds.x + ptX
            y = win.bounds.y + ptY
        } else if coordSpace != "screen" {
            throw BridgeError(code: "INVALID_ARGS", message: "Invalid --coord-space: \(coordSpace)")
        }

        let point = CGPoint(x: x, y: y)
        let buttonStr = (flags["button"] ?? "left").lowercased()
        let cgButton: CGMouseButton
        let downType: CGEventType
        let upType: CGEventType

        switch buttonStr {
        case "left":
            cgButton = .left
            downType = .leftMouseDown
            upType = .leftMouseUp
        case "right":
            cgButton = .right
            downType = .rightMouseDown
            upType = .rightMouseUp
        case "center", "middle":
            cgButton = .center
            downType = .otherMouseDown
            upType = .otherMouseUp
        default:
            throw BridgeError(code: "INVALID_ARGS", message: "Invalid --button: \(buttonStr)")
        }

        switch action {
        case "move":
            guard let moveEvent = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) else {
                throw BridgeError(code: "EVENT_ERROR", message: "Failed to create mouse move event")
            }
            moveEvent.post(tap: .cghidEventTap)

        case "click":
            guard let win = expectedWindow else {
                throw BridgeError(code: "WINDOW_OCCLUDED", message: "windowId is required to verify topmost target before click.")
            }
            try verifyWindowTopmostAt(point: point, expectedWindowId: win.windowId)
            postClick(at: point, button: cgButton, downType: downType, upType: upType, clickCount: 1)

        case "double_click":
            guard let win = expectedWindow else {
                throw BridgeError(code: "WINDOW_OCCLUDED", message: "windowId is required to verify topmost target before double_click.")
            }
            try verifyWindowTopmostAt(point: point, expectedWindowId: win.windowId)
            postClick(at: point, button: cgButton, downType: downType, upType: upType, clickCount: 1)
            usleep(40_000)
            postClick(at: point, button: cgButton, downType: downType, upType: upType, clickCount: 2)

        case "drag":
            guard let win = expectedWindow else {
                throw BridgeError(code: "WINDOW_OCCLUDED", message: "windowId is required to verify topmost target before drag.")
            }
            guard let rawEndXStr = flags["end-x"], let rawEndX = Double(rawEndXStr),
                  let rawEndYStr = flags["end-y"], let rawEndY = Double(rawEndYStr) else {
                throw BridgeError(code: "INVALID_ARGS", message: "drag requires --end-x and --end-y")
            }
            var endX = rawEndX
            var endY = rawEndY
            if (coordSpace == "window" || coordSpace == "image_pixels") {
                let ptEndX = coordSpace == "image_pixels" ? (rawEndX / windowScale) : rawEndX
                let ptEndY = coordSpace == "image_pixels" ? (rawEndY / windowScale) : rawEndY
                if ptEndX < 0 || ptEndX > win.bounds.width || ptEndY < 0 || ptEndY > win.bounds.height {
                    throw BridgeError(
                        code: "OUT_OF_BOUNDS",
                        message: "Relative drag target (\(ptEndX), \(ptEndY) pts) is outside window bounds (\(win.bounds.width)x\(win.bounds.height) pts)."
                    )
                }
                endX = win.bounds.x + ptEndX
                endY = win.bounds.y + ptEndY
            }
            let endPoint = CGPoint(x: endX, y: endY)
            try verifyWindowTopmostAt(point: point, expectedWindowId: win.windowId)
            try verifyWindowTopmostAt(point: endPoint, expectedWindowId: win.windowId)
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(20_000)
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(40_000)
            let steps = 10
            for step in 1...steps {
                let t = Double(step) / Double(steps)
                let cur = CGPoint(x: x + (endX - x) * t, y: y + (endY - y) * t)
                CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: cur, mouseButton: .left)?.post(tap: .cghidEventTap)
                usleep(12_000)
            }
            CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: endPoint, mouseButton: .left)?.post(tap: .cghidEventTap)

        case "scroll":
            guard let win = expectedWindow else {
                throw BridgeError(code: "WINDOW_OCCLUDED", message: "windowId is required to verify topmost target before scroll.")
            }
            try verifyWindowTopmostAt(point: point, expectedWindowId: win.windowId)
            let deltaY = Int32(flags["delta-y"] ?? "0") ?? 0
            let deltaX = Int32(flags["delta-x"] ?? "0") ?? 0
            CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
            usleep(15_000)
            guard let scrollEvent = CGEvent(
                scrollWheelEvent2Source: nil,
                units: .pixel,
                wheelCount: 2,
                wheel1: deltaY,
                wheel2: deltaX,
                wheel3: 0
            ) else {
                throw BridgeError(code: "EVENT_ERROR", message: "Failed to create scroll event")
            }
            scrollEvent.post(tap: .cghidEventTap)

        default:
            throw BridgeError(code: "INVALID_ARGS", message: "Unknown mouse action: \(action)")
        }

        struct Response: Encodable {
            let ok = true
            let action: String
            let x: Double
            let y: Double
            let activeApp: String
        }
        try emitJSON(Response(
            action: action,
            x: x,
            y: y,
            activeApp: frontmost.localizedName ?? "Unknown"
        ))
    }

    static func postClick(at point: CGPoint, button: CGMouseButton, downType: CGEventType, upType: CGEventType, clickCount: Int64) {
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button)?.post(tap: .cghidEventTap)
        usleep(15_000)
        if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: button) {
            down.setIntegerValueField(.mouseEventClickState, value: clickCount)
            down.post(tap: .cghidEventTap)
        }
        usleep(20_000)
        if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: button) {
            up.setIntegerValueField(.mouseEventClickState, value: clickCount)
            up.post(tap: .cghidEventTap)
        }
    }

    static func tryAXSelectedTextInput(pid: Int32, text: String) -> (applied: Bool, verified: Bool) {
        let appElement = AXUIElementCreateApplication(pid)
        var focusedElRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedElRef) == .success,
              let elRef = focusedElRef,
              CFGetTypeID(elRef) == AXUIElementGetTypeID() else {
            return (false, false)
        }
        let focusedEl = (elRef as! AXUIElement)
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(focusedEl, kAXSelectedTextAttribute as CFString, &settable) == .success,
              settable.boolValue else {
            return (false, false)
        }

        let err = AXUIElementSetAttributeValue(focusedEl, kAXSelectedTextAttribute as CFString, text as CFTypeRef)
        guard err == .success else {
            return (false, false)
        }

        #if DEBUG
        if ProcessInfo.processInfo.environment["MACOS_CONTROL_TEST_SKIP_AX_READBACK"] == "1" {
            return (true, false)
        }
        #endif

        var valRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(focusedEl, kAXValueAttribute as CFString, &valRef) == .success,
           let afterVal = valRef as? String {
            return (true, afterVal.contains(text))
        }
        return (true, false)
    }

    static func handleKeyboard(args: [String]) throws {
        let flags = parseFlags(args)
        try MacosControlConfig.enforceInputPolicy(
            requiresForeground: true,
            requestedMode: flags["input-mode"],
            coordFallback: false,
            unsupportedInBackground: true
        )
        guard let action = flags["action"] else {
            throw BridgeError(code: "INVALID_ARGS", message: "Missing --action")
        }

        try requireAccessibilityPermission()

        var expectedWindow: WindowInfo?
        if let idStr = flags["window-id"], let windowId = UInt32(idStr) {
            let win = try findWindow(byId: windowId)
            try MacosControlConfig.validateAppAccess(
                appName: win.appName,
                bundleId: win.bundleId,
                context: "keyboard_action"
            )
            expectedWindow = win
        }

        let frontmost = try requireFrontmostAllowedApp(expectedWindow: expectedWindow)

        var usedMethod = "cgevent"
        var verified = false

        switch action {
        case "paste_text":
            usedMethod = "pasteboard_cmd_v"
            guard let text = flags["text"] else {
                throw BridgeError(code: "INVALID_ARGS", message: "paste_text requires --text")
            }
            let rawDelayMs = Int(flags["paste-delay-ms"] ?? "250") ?? 250
            let pasteDelayMs = max(50, min(2000, rawDelayMs))

            let pasteboard = NSPasteboard.general
            let snapshots: [[(NSPasteboard.PasteboardType, Data)]] = (pasteboard.pasteboardItems ?? []).map { item in
                item.types.compactMap { type in
                    guard let data = item.data(forType: type) else { return nil }
                    return (type, data)
                }
            }

            let tempItem = NSPasteboardItem()
            tempItem.setString(text, forType: .string)
            tempItem.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
            tempItem.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"))

            pasteboard.clearContents()
            guard pasteboard.writeObjects([tempItem]) else {
                throw BridgeError(code: "PASTEBOARD_ERROR", message: "Failed to write text to NSPasteboard.")
            }
            let ourChangeCount = pasteboard.changeCount

            // Virtual key 9 = 'v' on US QWERTY layout
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 9, keyDown: false) else {
                throw BridgeError(code: "EVENT_ERROR", message: "Failed to create Cmd+V event")
            }
            down.flags = .maskCommand
            up.flags = .maskCommand
            down.post(tap: .cghidEventTap)
            usleep(20_000)
            up.post(tap: .cghidEventTap)

            // Wait for target app to read pasteboard, then restore only if clipboard wasn't modified externally
            usleep(UInt32(pasteDelayMs) * 1000)
            if pasteboard.changeCount == ourChangeCount {
                pasteboard.clearContents()
                let restoredItems: [NSPasteboardItem] = snapshots.compactMap { pairs in
                    guard !pairs.isEmpty else { return nil }
                    let item = NSPasteboardItem()
                    for (type, data) in pairs {
                        item.setData(data, forType: type)
                    }
                    return item
                }
                if !restoredItems.isEmpty {
                    pasteboard.writeObjects(restoredItems)
                }
            }

        case "type_text":
            guard let text = flags["text"] else {
                throw BridgeError(code: "INVALID_ARGS", message: "type_text requires --text")
            }
            #if DEBUG
            let forceCGEvent = flags["force-cgevent"] == "true"
                || ProcessInfo.processInfo.environment["MACOS_CONTROL_FORCE_CGEVENT"] == "1"
            let axResult = forceCGEvent
                ? (applied: false, verified: false)
                : tryAXSelectedTextInput(pid: frontmost.processIdentifier, text: text)
            #else
            let axResult = tryAXSelectedTextInput(pid: frontmost.processIdentifier, text: text)
            #endif
            if axResult.applied {
                usedMethod = "ax_selected_text"
                verified = axResult.verified
            } else {
                usedMethod = "cgevent_unicode"
                // Wait briefly after focus/activation so the target app's text input context
                // finishes initializing before posting CGEvent unicode keystrokes.
                usleep(150_000)
                let initialFocusedWindow = currentFocusedAXWindow(pid: frontmost.processIdentifier)
                for (idx, char) in text.enumerated() {
                    if idx > 0 {
                        // Drain pending AppKit/NSWorkspace notifications without blocking
                        RunLoop.current.run(mode: .default, before: Date())
                        // Re-verify frontmost app (and focused window if available) before every keystroke
                        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == frontmost.processIdentifier else {
                            throw BridgeError(
                                code: "FOCUS_LOST",
                                message: "Aborted type_text at character \(idx)/\(text.count): frontmost application changed."
                            )
                        }
                        if let expectedWin = initialFocusedWindow,
                           let nowWin = currentFocusedAXWindow(pid: frontmost.processIdentifier),
                           !CFEqual(expectedWin, nowWin) {
                            throw BridgeError(
                                code: "FOCUS_LOST",
                                message: "Aborted type_text at character \(idx)/\(text.count): focused window changed."
                            )
                        }
                    }
                    var utf16 = Array(String(char).utf16)
                    if let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: true),
                       let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: 49, keyDown: false) {
                        keyDown.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
                        keyUp.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: &utf16)
                        keyDown.post(tap: .cghidEventTap)
                        usleep(6_000)
                        keyUp.post(tap: .cghidEventTap)
                    }
                    usleep(18_000)
                }
            }

        case "key_press":
            usedMethod = "cgevent_key_press"
            guard let keyName = flags["key"] else {
                throw BridgeError(code: "INVALID_ARGS", message: "key_press requires --key")
            }
            guard let keyCode = keyCodeMap[keyName.lowercased()] else {
                throw BridgeError(code: "INVALID_ARGS", message: "Unsupported key name: \(keyName)")
            }
            var eventFlags: CGEventFlags = []
            if let modStr = flags["modifiers"], !modStr.isEmpty {
                for mod in modStr.split(separator: ",").map({ $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }) {
                    switch mod {
                    case "cmd", "command", "meta":
                        eventFlags.insert(.maskCommand)
                    case "shift":
                        eventFlags.insert(.maskShift)
                    case "alt", "option", "opt":
                        eventFlags.insert(.maskAlternate)
                    case "ctrl", "control":
                        eventFlags.insert(.maskControl)
                    default:
                        throw BridgeError(code: "INVALID_ARGS", message: "Unsupported modifier: \(mod)")
                    }
                }
            }

            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else {
                throw BridgeError(code: "EVENT_ERROR", message: "Failed to create keyboard event")
            }
            down.flags = eventFlags
            up.flags = eventFlags
            down.post(tap: .cghidEventTap)
            usleep(20_000)
            up.post(tap: .cghidEventTap)

        default:
            throw BridgeError(code: "INVALID_ARGS", message: "Unknown keyboard action: \(action)")
        }

        struct Response: Encodable {
            let ok = true
            let action: String
            let activeApp: String
            let method: String
            let verified: Bool
        }
        try emitJSON(Response(
            action: action,
            activeApp: frontmost.localizedName ?? "Unknown",
            method: usedMethod,
            verified: verified
        ))
    }

    static let keyCodeMap: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
        "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16,
        "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24,
        "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32,
        "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38,
        "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
        ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51,
        "escape": 53, "esc": 53,
        "f17": 64, "f18": 79, "f19": 80, "f20": 90,
        "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100, "f9": 101, "f11": 103,
        "f13": 105, "f16": 106, "f14": 107, "f10": 109, "f12": 111, "f15": 113,
        "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119,
        "f2": 120, "pagedown": 121, "f1": 122,
        "left": 123, "right": 124, "down": 125, "up": 126
    ]

    // MARK: - Phase 2: Accessibility-first Observe & Semantic Action

    struct AXElementNode: Encodable {
        let elementId: String
        let axPath: [Int]
        let parentId: String?
        let depth: Int
        let role: String
        let subrole: String?
        let label: String
        let value: String?
        let enabled: Bool
        let focused: Bool
        let bounds: WindowBounds?
        let actions: [String]
    }

    static func truncateString(_ str: String, maxLen: Int) -> String {
        if str.count <= maxLen { return str }
        return String(str.prefix(maxLen)) + "…"
    }

    static func axCopyString(_ element: AXUIElement, _ attr: String) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr as CFString, &ref) == .success,
              let val = ref else {
            return nil
        }
        if let s = val as? String {
            return s
        }
        if let num = val as? NSNumber {
            return num.stringValue
        }
        return nil
    }

    static func axCopyBool(_ element: AXUIElement, _ attr: String) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attr as CFString, &ref) == .success,
              let val = ref else {
            return nil
        }
        if let b = val as? Bool { return b }
        if let n = val as? NSNumber { return n.boolValue }
        return nil
    }

    static func axCopyLabel(_ element: AXUIElement) -> String {
        for attr in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute] {
            if let s = axCopyString(element, attr as String), !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return truncateString(s, maxLen: 200)
            }
        }
        return ""
    }

    static func axCopyActionNames(_ element: AXUIElement) -> [String] {
        var namesRef: CFArray?
        guard AXUIElementCopyActionNames(element, &namesRef) == .success,
              let names = namesRef as? [String] else {
            return []
        }
        return names
    }

    static func axCopyChildren(_ element: AXUIElement) -> [AXUIElement] {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &ref) == .success,
              let children = ref as? [AXUIElement] else {
            return []
        }
        return children
    }

    static func axElementBounds(_ element: AXUIElement) -> WindowBounds? {
        guard let pos = axWindowPosition(element), let size = axWindowSize(element),
              size.width > 0, size.height > 0 else {
            return nil
        }
        return WindowBounds(
            x: Double(pos.x),
            y: Double(pos.y),
            width: Double(size.width),
            height: Double(size.height)
        )
    }

    static func handleObserve(args: [String]) throws {
        let flags = parseFlags(args)
        guard let idStr = flags["window-id"], let windowId = UInt32(idStr) else {
            throw BridgeError(code: "INVALID_ARGS", message: "Missing or invalid --window-id")
        }

        try requireAccessibilityPermission()
        let window = try findWindow(byId: windowId)
        try MacosControlConfig.validateAppAccess(
            appName: window.appName,
            bundleId: window.bundleId,
            context: "observe_window"
        )

        let maxDepth = max(1, min(15, Int(flags["max-depth"] ?? "6") ?? 6))
        let maxNodes = max(1, min(500, Int(flags["max-nodes"] ?? "150") ?? 150))
        let includeBounds = (flags["include-bounds"] ?? "true").lowercased() != "false"

        guard let axWindow = try findAXWindow(pid: window.pid, target: window) else {
            throw BridgeError(
                code: "AX_WINDOW_NOT_FOUND",
                message: "Could not locate AXUIElement for windowId \(windowId) ('\(window.title)')."
            )
        }

        let frontmostPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let isWindowFocused: Bool
        if frontmostPid == window.pid, let focusedWin = currentFocusedAXWindow(pid: window.pid) {
            isWindowFocused = CFEqual(focusedWin, axWindow)
        } else {
            isWindowFocused = false
        }

        var elements: [AXElementNode] = []
        var truncated = false
        var truncationReason: String? = nil

        var queue: [(el: AXUIElement, path: [Int], depth: Int, parentId: String?)] = [(axWindow, [], 0, nil)]
        var head = 0

        while head < queue.count {
            if elements.count >= maxNodes {
                truncated = true
                truncationReason = "max_nodes"
                break
            }
            let current = queue[head]
            head += 1

            let elementId = "el_\(elements.count)"
            let role = axCopyString(current.el, kAXRoleAttribute as String) ?? "AXUnknown"
            let subrole = axCopyString(current.el, kAXSubroleAttribute as String)
            let label = axCopyLabel(current.el)
            let isSecureField = role == "AXSecureTextField" || subrole == "AXSecureTextField"
            let rawValue = isSecureField ? nil : axCopyString(current.el, kAXValueAttribute as String)
            let value = rawValue.map { truncateString($0, maxLen: 500) }
            let enabled = axCopyBool(current.el, kAXEnabledAttribute as String) ?? true
            let focused = axCopyBool(current.el, kAXFocusedAttribute as String) ?? false
            let bounds = includeBounds ? axElementBounds(current.el) : nil
            let actions = axCopyActionNames(current.el)

            elements.append(AXElementNode(
                elementId: elementId,
                axPath: current.path,
                parentId: current.parentId,
                depth: current.depth,
                role: role,
                subrole: subrole,
                label: label,
                value: value,
                enabled: enabled,
                focused: focused,
                bounds: bounds,
                actions: actions
            ))

            if current.depth < maxDepth {
                let children = axCopyChildren(current.el)
                for (idx, child) in children.enumerated() {
                    queue.append((child, current.path + [idx], current.depth + 1, elementId))
                }
            } else if !axCopyChildren(current.el).isEmpty {
                truncated = true
                if truncationReason == nil {
                    truncationReason = "max_depth"
                }
            }
        }

        struct Response: Encodable {
            let ok = true
            let windowId: UInt32
            let pid: Int32
            let appName: String
            let bundleId: String
            let title: String
            let bounds: WindowBounds
            let isFocused: Bool
            let totalNodesReturned: Int
            let truncated: Bool
            let truncationReason: String?
            let elements: [AXElementNode]
        }

        try emitJSON(Response(
            windowId: window.windowId,
            pid: window.pid,
            appName: window.appName,
            bundleId: window.bundleId,
            title: window.title,
            bounds: window.bounds,
            isFocused: isWindowFocused,
            totalNodesReturned: elements.count,
            truncated: truncated,
            truncationReason: truncationReason,
            elements: elements
        ))
    }

    static func resolveAXElementByPath(root: AXUIElement, path: [Int]) -> AXUIElement? {
        var current = root
        for idx in path {
            let children = axCopyChildren(current)
            guard idx >= 0 && idx < children.count else {
                return nil
            }
            current = children[idx]
        }
        return current
    }

    static func handleAXAction(args: [String]) throws {
        let flags = parseFlags(args)
        guard let idStr = flags["window-id"], let windowId = UInt32(idStr),
              let action = flags["action"],
              let pathStr = flags["ax-path"],
              let expectedRole = flags["expected-role"] else {
            throw BridgeError(code: "INVALID_ARGS", message: "ax-action requires --window-id, --action, --ax-path, and --expected-role")
        }

        let axPath: [Int] = pathStr.isEmpty
            ? []
            : try pathStr.split(separator: ",").map { part in
                guard let idx = Int(part.trimmingCharacters(in: .whitespaces)) else {
                    throw BridgeError(code: "INVALID_ARGS", message: "Invalid --ax-path component: \(part)")
                }
                return idx
            }

        let expectedLabel = flags["expected-label"] ?? ""
        let coordFallback = (flags["coord-fallback"] ?? "false").lowercased() == "true"
        let inputMode = try MacosControlConfig.enforceInputPolicy(
            requiresForeground: false,
            requestedMode: flags["input-mode"],
            coordFallback: coordFallback
        )

        if inputMode == .backgroundStrict && (action == "focus" || action == "show_menu") {
            let allowFocusActions = ["1", "true"].contains(
                (ProcessInfo.processInfo.environment["MACOS_CONTROL_ALLOW_BACKGROUND_FOCUS_ACTIONS"] ?? "")
                    .trimmingCharacters(in: .whitespacesAndNewlines)
                    .lowercased()
            )
            if !allowFocusActions {
                throw BridgeError(
                    code: "BACKGROUND_INPUT_UNSUPPORTED",
                    message: "ax_action '\(action)' can activate windows or open focus-stealing menus and is disabled in 'background_strict' mode."
                )
            }
        }

        try requireAccessibilityPermission()
        let window = try findWindow(byId: windowId)
        try MacosControlConfig.validateAppAccess(
            appName: window.appName,
            bundleId: window.bundleId,
            context: "ax_action"
        )

        guard let axWindow = try findAXWindow(pid: window.pid, target: window) else {
            throw BridgeError(code: "STALE_TARGET", message: "Target window \(windowId) no longer exists in AX hierarchy.")
        }

        let preFocus = captureFocusState()
        if inputMode == .backgroundStrict {
            if preFocus.focusedWindowId == window.windowId {
                throw BridgeError(
                    code: "USER_INTERFERENCE_DETECTED",
                    message: "Target window \(windowId) ('\(window.appName)') is currently focused by the user. Refusing background action to avoid interfering."
                )
            }
            if preFocus.pid == window.pid,
               let focusedWin = preFocus.focusedAXWindow,
               CFEqual(focusedWin, axWindow) {
                throw BridgeError(
                    code: "USER_INTERFERENCE_DETECTED",
                    message: "Target window \(windowId) ('\(window.appName)') is currently focused by the user. Refusing background action to avoid interfering."
                )
            }
        }

        guard let targetEl = resolveAXElementByPath(root: axWindow, path: axPath) else {
            throw BridgeError(code: "STALE_TARGET", message: "Target element at path [\(pathStr)] no longer exists in AX hierarchy.")
        }

        let actualRole = axCopyString(targetEl, kAXRoleAttribute as String) ?? "AXUnknown"
        if actualRole != expectedRole {
            throw BridgeError(
                code: "STALE_TARGET",
                message: "Target element role changed (expected '\(expectedRole)', got '\(actualRole)'). Re-observe before acting."
            )
        }

        let actualLabel = axCopyLabel(targetEl)
        if !expectedLabel.isEmpty && actualLabel != expectedLabel {
            throw BridgeError(
                code: "STALE_TARGET",
                message: "Target element label changed (expected '\(expectedLabel)', got '\(actualLabel)'). Re-observe before acting."
            )
        }

        var method = "ax_action"
        var status = "action_sent"
        var verified = false
        var readBackValue: String? = nil

        let axActionMap: [String: String] = [
            "press": kAXPressAction as String,
            "increment": kAXIncrementAction as String,
            "decrement": kAXDecrementAction as String,
            "show_menu": kAXShowMenuAction as String,
            "confirm": kAXConfirmAction as String,
            "cancel": kAXCancelAction as String,
        ]

        if let axActionName = axActionMap[action] {
            let supportedActions = axCopyActionNames(targetEl)
            let beforeValue = axCopyString(targetEl, kAXValueAttribute as String)

            if supportedActions.contains(axActionName) {
                let err = AXUIElementPerformAction(targetEl, axActionName as CFString)
                if err == .success {
                    usleep(30_000)
                    let afterValue = axCopyString(targetEl, kAXValueAttribute as String)
                    readBackValue = afterValue.map { truncateString($0, maxLen: 200) }
                    if let bv = beforeValue, let av = afterValue, bv != av {
                        status = "verified"
                        verified = true
                    } else if action == "increment" || action == "decrement" {
                        status = "unverified"
                        verified = false
                    } else {
                        status = "action_sent"
                        verified = false
                    }
                } else if (err == .actionUnsupported || err == .notImplemented) && coordFallback && action == "press" {
                    guard let bounds = axElementBounds(targetEl) else {
                        throw BridgeError(code: "AX_ACTION_FAILED", message: "AXPerformAction failed (\(err.rawValue)) and element has no bounds for coordinate fallback.")
                    }
                    _ = try requireFrontmostAllowedApp(expectedWindow: window)
                    let center = CGPoint(x: bounds.x + bounds.width / 2.0, y: bounds.y + bounds.height / 2.0)
                    try verifyWindowTopmostAt(point: center, expectedWindowId: window.windowId)
                    postClick(at: center, button: .left, downType: .leftMouseDown, upType: .leftMouseUp, clickCount: 1)
                    method = "coordinate_fallback"
                    status = "action_sent"
                    verified = false
                } else {
                    throw BridgeError(code: "AX_ACTION_FAILED", message: "AXUIElementPerformAction('\(axActionName)') failed with AXError \(err.rawValue). Not retrying.")
                }
            } else if coordFallback && action == "press" {
                guard let bounds = axElementBounds(targetEl) else {
                    throw BridgeError(code: "AX_ACTION_UNSUPPORTED", message: "Element '\(actualRole)' does not support '\(axActionName)' and has no bounds for coordinate fallback.")
                }
                _ = try requireFrontmostAllowedApp(expectedWindow: window)
                let center = CGPoint(x: bounds.x + bounds.width / 2.0, y: bounds.y + bounds.height / 2.0)
                try verifyWindowTopmostAt(point: center, expectedWindowId: window.windowId)
                postClick(at: center, button: .left, downType: .leftMouseDown, upType: .leftMouseUp, clickCount: 1)
                method = "coordinate_fallback"
                status = "action_sent"
                verified = false
            } else {
                throw BridgeError(code: "AX_ACTION_UNSUPPORTED", message: "Element '\(actualRole)' does not support action '\(axActionName)'.")
            }
        } else if action == "focus" {
            method = "ax_attribute"
            var settable = DarwinBoolean(false)
            if AXUIElementIsAttributeSettable(targetEl, kAXFocusedAttribute as CFString, &settable) == .success, settable.boolValue {
                let err = AXUIElementSetAttributeValue(targetEl, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                if err != .success {
                    throw BridgeError(code: "AX_ACTION_FAILED", message: "Failed to set kAXFocusedAttribute (AXError \(err.rawValue)).")
                }
            } else if inputMode == .foreground {
                _ = try requireFrontmostAllowedApp(expectedWindow: window)
                _ = AXUIElementSetAttributeValue(targetEl, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            } else {
                throw BridgeError(
                    code: "BACKGROUND_INPUT_UNSUPPORTED",
                    message: "Element '\(actualRole)' does not support setting kAXFocusedAttribute in background_strict mode."
                )
            }
            usleep(30_000)
            let isFocusedNow = axCopyBool(targetEl, kAXFocusedAttribute as String) ?? false
            if isFocusedNow {
                status = "verified"
                verified = true
            } else {
                status = "unverified"
                verified = false
            }
        } else if action == "set_value" {
            guard let text = flags["text"] else {
                throw BridgeError(code: "INVALID_ARGS", message: "ax-action 'set_value' requires --text")
            }
            var valueSettable = DarwinBoolean(false)
            var selSettable = DarwinBoolean(false)
            let canSetValue = AXUIElementIsAttributeSettable(targetEl, kAXValueAttribute as CFString, &valueSettable) == .success && valueSettable.boolValue
            let canSetSel = AXUIElementIsAttributeSettable(targetEl, kAXSelectedTextAttribute as CFString, &selSettable) == .success && selSettable.boolValue

            if canSetValue {
                method = "ax_value"
                let err = AXUIElementSetAttributeValue(targetEl, kAXValueAttribute as CFString, text as CFTypeRef)
                if err != .success {
                    throw BridgeError(code: "AX_ACTION_FAILED", message: "Failed to set kAXValueAttribute (AXError \(err.rawValue)).")
                }
            } else if canSetSel {
                method = "ax_selected_text"
                let err = AXUIElementSetAttributeValue(targetEl, kAXSelectedTextAttribute as CFString, text as CFTypeRef)
                if err != .success {
                    throw BridgeError(code: "AX_ACTION_FAILED", message: "Failed to set kAXSelectedTextAttribute (AXError \(err.rawValue)).")
                }
            } else if coordFallback, let bounds = axElementBounds(targetEl) {
                method = "coordinate_fallback"
                _ = try requireFrontmostAllowedApp(expectedWindow: window)
                let center = CGPoint(x: bounds.x + bounds.width / 2.0, y: bounds.y + bounds.height / 2.0)
                try verifyWindowTopmostAt(point: center, expectedWindowId: window.windowId)
                postClick(at: center, button: .left, downType: .leftMouseDown, upType: .leftMouseUp, clickCount: 1)
                usleep(50_000)
                let fallbackRes = tryAXSelectedTextInput(pid: window.pid, text: text)
                if !fallbackRes.applied {
                    status = "action_sent"
                    verified = false
                }
            } else {
                throw BridgeError(code: "AX_ACTION_UNSUPPORTED", message: "Target element '\(actualRole)' does not support setting value.")
            }

            usleep(30_000)
            let afterVal = axCopyString(targetEl, kAXValueAttribute as String)
            readBackValue = afterVal.map { truncateString($0, maxLen: 200) }
            if let av = afterVal, (av == text || av.contains(text)) {
                status = "verified"
                verified = true
            } else if status != "action_sent" {
                status = "unverified"
                verified = false
            }
        } else {
            throw BridgeError(code: "INVALID_ARGS", message: "Unknown ax-action: \(action)")
        }

        if inputMode == .backgroundStrict {
            let postFocus = captureFocusState()
            let pidChanged = postFocus.pid != preFocus.pid
            let windowIdChanged = postFocus.focusedWindowId != preFocus.focusedWindowId
            let axWindowChanged: Bool = {
                switch (preFocus.focusedAXWindow, postFocus.focusedAXWindow) {
                case (nil, nil):
                    return false
                case let (pre?, post?):
                    return !CFEqual(pre, post)
                default:
                    return true
                }
            }()
            if pidChanged || windowIdChanged || axWindowChanged {
                throw BridgeError(
                    code: "USER_INTERFERENCE_DETECTED",
                    message: "Foreground/focus state changed during background ax_action (pid \(preFocus.pid)->\(postFocus.pid), windowId \(preFocus.focusedWindowId.map(String.init) ?? "nil")->\(postFocus.focusedWindowId.map(String.init) ?? "nil")). Stopping without restoring focus."
                )
            }
        }

        let resultCode = verified ? "VERIFIED_SUCCESS" : "ACTION_DISPATCHED_UNVERIFIED"

        struct Response: Encodable {
            let ok = true
            let action: String
            let status: String
            let resultCode: String
            let inputMode: String
            let method: String
            let verified: Bool
            let role: String
            let label: String
            let readBackValue: String?
        }

        try emitJSON(Response(
            action: action,
            status: status,
            resultCode: resultCode,
            inputMode: inputMode.rawValue,
            method: method,
            verified: verified,
            role: actualRole,
            label: actualLabel,
            readBackValue: readBackValue
        ))
    }
}
