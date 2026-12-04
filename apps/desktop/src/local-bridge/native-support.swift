import AppKit
import Darwin
import Foundation
import Security

struct ConnectionDetails: Decodable {
    let account: String
    let origin: String
    let drive: String
    let folder: String
}

struct ConnectionPermissions: Encodable {
    let write: Bool
    let execute: Bool
    let terminal: Bool
}

private final class ConsentDocumentView: NSView {
    override var isFlipped: Bool { true }
}

private final class ConsentActions: NSObject {
    @objc func allowConnection(_ sender: NSButton) {
        NSApp.stopModal(withCode: .OK)
    }

    @objc func cancelConnection(_ sender: NSButton) {
        NSApp.stopModal(withCode: .cancel)
    }
}

func confirmConnection() -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let details = try? JSONDecoder().decode(ConnectionDetails.self, from: input) else { exit(1) }

    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)

    let visibleScreen = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
    let windowWidth = min(520, (visibleScreen?.width ?? 600) - 40)
    let maxWindowHeight = min(620, (visibleScreen?.height ?? 720) - 80)
    let padding: CGFloat = 20
    let contentWidth = windowWidth - padding * 2
    let footerHeight: CGFloat = 62

    // Size the document from its wrapped contents and keep the action row visible
    // even when a long account or folder path makes the review scroll.
    let review = NSStackView()
    review.orientation = .vertical
    review.alignment = .leading
    review.spacing = 8

    @discardableResult
    func label(_ content: String, font: NSFont = .systemFont(ofSize: NSFont.systemFontSize),
               color: NSColor = .labelColor, wrapLongValues: Bool = false) -> NSTextField {
        let text = NSTextField(wrappingLabelWithString: content)
        text.font = font
        text.textColor = color
        text.preferredMaxLayoutWidth = contentWidth
        text.lineBreakMode = wrapLongValues ? .byCharWrapping : .byWordWrapping
        review.addArrangedSubview(text)
        let measurementBounds = NSRect(x: 0, y: 0, width: contentWidth, height: CGFloat.greatestFiniteMagnitude)
        let measuredHeight = text.cell?.cellSize(forBounds: measurementBounds).height ?? text.fittingSize.height
        NSLayoutConstraint.activate([
            text.widthAnchor.constraint(equalToConstant: contentWidth),
            text.heightAnchor.constraint(greaterThanOrEqualToConstant: ceil(measuredHeight))
        ])
        return text
    }

    func checkbox(_ title: String, description: String) -> NSButton {
        let button = NSButton(checkboxWithTitle: title, target: nil, action: nil)
        button.state = .off
        review.addArrangedSubview(button)
        let explanation = label(description, color: .secondaryLabelColor)
        review.setCustomSpacing(12, after: explanation)
        return button
    }

    label("Allow this computer to connect?", font: .boldSystemFont(ofSize: 19))
    let account = label("PageSpace account: \(details.account)", wrapLongValues: true)
    account.isSelectable = true
    label("Deployment: \(details.origin)", wrapLongValues: true)
    label("Drive: \(details.drive)", wrapLongValues: true)
    let folder = label("Folder: \(details.folder)", wrapLongValues: true)
    folder.isSelectable = true
    review.setCustomSpacing(16, after: folder)

    label("PageSpace can read files in this folder.", font: .boldSystemFont(ofSize: NSFont.systemFontSize))
    let write = checkbox("Write files", description: "Sensitive writes require separate passkey approval.")
    let execute = checkbox("Run commands", description: "Approved commands run with your macOS privileges and can reach beyond this folder.")
    let terminal = checkbox("Open a terminal", description: "Opening a terminal requires separate passkey approval. The shell can reach beyond this folder.")
    label("File contents and command or terminal results can be sent to PageSpace. Closing this window after connecting keeps the connection available. Disconnect or quit from the menu bar to stop it.", color: .secondaryLabelColor)

    let reviewHeight = ceil(review.fittingSize.height)
    let documentHeight = reviewHeight + padding * 2
    let viewportHeight = min(documentHeight, maxWindowHeight - footerHeight)
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: windowWidth, height: viewportHeight + footerHeight),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    window.title = "PageSpace Desktop"
    window.isReleasedWhenClosed = false
    guard let contentView = window.contentView else { exit(1) }

    let scroll = NSScrollView(frame: NSRect(x: 0, y: footerHeight, width: windowWidth, height: viewportHeight))
    scroll.scrollerStyle = .overlay
    scroll.hasVerticalScroller = documentHeight > viewportHeight
    scroll.drawsBackground = false
    let document = ConsentDocumentView(frame: NSRect(x: 0, y: 0, width: windowWidth, height: documentHeight))
    review.frame = NSRect(x: padding, y: padding, width: contentWidth, height: reviewHeight)
    document.addSubview(review)
    scroll.documentView = document
    contentView.addSubview(scroll)

    let actions = ConsentActions()
    let cancel = NSButton(title: "Cancel", target: actions, action: #selector(ConsentActions.cancelConnection(_:)))
    cancel.keyEquivalent = "\u{1b}"
    let allow = NSButton(title: "Allow connection", target: actions, action: #selector(ConsentActions.allowConnection(_:)))
    let buttons = NSStackView(views: [cancel, allow])
    buttons.orientation = .horizontal
    buttons.spacing = 8
    let buttonSize = buttons.fittingSize
    buttons.frame = NSRect(x: windowWidth - padding - buttonSize.width, y: (footerHeight - buttonSize.height) / 2,
                           width: buttonSize.width, height: buttonSize.height)
    contentView.addSubview(buttons)
    contentView.layoutSubtreeIfNeeded()
    window.recalculateKeyViewLoop()
    window.initialFirstResponder = cancel
    window.center()

    application.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
    let response = withExtendedLifetime(actions) { application.runModal(for: window) }
    guard response == .OK else { exit(2) }
    let decision = ConnectionPermissions(write: write.state == .on, execute: execute.state == .on, terminal: terminal.state == .on)
    guard let result = try? JSONEncoder().encode(decision) else { exit(1) }
    FileHandle.standardOutput.write(result)
    exit(0)
}

struct FileOperation: Decodable {
    let root: String
    let rootDevice: String
    let rootInode: String
    let path: String
    let maxContentBytes: Int?
    let contentB64: String?
    let mode: UInt16?
}

let fileLimit = 1024 * 1024

func respondToFileRequest(_ result: [String: Any]) -> Never {
    guard let data = try? JSONSerialization.data(withJSONObject: result, options: .withoutEscapingSlashes) else { exit(1) }
    FileHandle.standardOutput.write(data)
    exit(0)
}

func readFileRequestData(_ file: FileHandle, through limit: Int) throws -> Data {
    var data = Data()
    while data.count < limit {
        guard let chunk = try file.read(upToCount: min(65536, limit - data.count)), !chunk.isEmpty else { break }
        data.append(chunk)
    }
    return data
}

func performFileOperation(writing: Bool) -> Never {
    guard #available(macOS 15.4, *) else { exit(1) }
    guard let input = try? readFileRequestData(FileHandle.standardInput, through: 2 * fileLimit + 1),
          input.count <= 2 * fileLimit,
          let request = try? JSONDecoder().decode(FileOperation.self, from: input),
          request.root.hasPrefix("/"), !request.root.utf8.contains(0),
          !request.path.utf8.contains(0),
          request.path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({
              !$0.isEmpty && $0 != "." && $0 != ".."
          }), !request.path.isEmpty else { exit(1) }

    let root = open(request.root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    var rootInfo = stat()
    guard root >= 0, fstat(root, &rootInfo) == 0,
          String(rootInfo.st_dev) == request.rootDevice, String(rootInfo.st_ino) == request.rootInode else {
        respondToFileRequest(["error": "approved_root_replaced"])
    }

    // A single kernel lookup from the still-open, identity-checked root.
    let confined = O_RESOLVE_BENEATH | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC
    let flags = confined | (writing ? O_WRONLY | O_CREAT : O_RDONLY)
    let mode = request.mode ?? 0o644
    let content = request.contentB64.flatMap { Data(base64Encoded: $0) }
    if writing && (mode > 0o777 || content == nil) { exit(1) }
    let fd = openat(root, request.path, flags, mode_t(mode))
    if fd < 0 {
        if !writing && errno == ENOENT { respondToFileRequest(["found": false]) }
        respondToFileRequest(["error": "File could not be opened within the approved folder."])
    }
    var info = stat()
    guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1 else {
        respondToFileRequest(["error": "The requested path must be a regular file with one link."])
    }

    let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    if writing, let content {
        if request.mode != nil && fchmod(fd, mode_t(mode)) != 0 { exit(1) }
        guard ftruncate(fd, 0) == 0 else { exit(1) }
        do {
            try file.write(contentsOf: content)
            respondToFileRequest(["ok": true])
        } catch { exit(1) }
    }

    guard let limit = request.maxContentBytes, (0...fileLimit).contains(limit) else { exit(1) }
    if info.st_size > limit { respondToFileRequest(["size": info.st_size]) }
    guard let data = try? readFileRequestData(file, through: limit + 1) else { exit(1) }
    if data.count > limit { respondToFileRequest(["size": data.count]) }
    respondToFileRequest(["found": true, "contentB64": data.base64EncodedString()])
}

if CommandLine.arguments == [CommandLine.arguments[0], "confirm"] {
    confirmConnection()
}
if CommandLine.arguments == [CommandLine.arguments[0], "fs-read"] { performFileOperation(writing: false) }
if CommandLine.arguments == [CommandLine.arguments[0], "fs-write"] { performFileOperation(writing: true) }

// The private key travels through pipes only. The app's signed helper owns
// this service in the current user's Keychain.
let arguments = CommandLine.arguments
guard arguments.count == 3, ["read", "write", "update", "delete"].contains(arguments[1]) else {
    exit(1)
}

let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "com.pagespace.app.local-bridge",
    kSecAttrAccount as String: arguments[2],
    kSecAttrSynchronizable as String: false
]

var status: OSStatus
switch arguments[1] {
case "read":
    var match: CFTypeRef?
    var lookup = query
    lookup[kSecReturnData as String] = true
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    status = SecItemCopyMatching(lookup as CFDictionary, &match)
    if status == errSecSuccess, let data = match as? Data {
        FileHandle.standardOutput.write(data)
    }
case "write", "update":
    guard let secret = try? readFileRequestData(FileHandle.standardInput, through: 131073),
          !secret.isEmpty, secret.count <= 131072 else { exit(1) }
    let value = [kSecValueData as String: secret]
    if arguments[1] == "update" {
        status = SecItemUpdate(query as CFDictionary, value as CFDictionary)
    } else {
        status = SecItemAdd(query.merging(value) { _, new in new } as CFDictionary, nil)
    }
default:
    status = SecItemDelete(query as CFDictionary)
}

exit(status == errSecSuccess ? 0 : status == errSecItemNotFound ? 2 : 1)
