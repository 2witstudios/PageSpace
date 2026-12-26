import AppKit
import Darwin
import Foundation
import Security

/** One access level the dialog offers, with the words the owner reads. */
struct ConsentLevel: Decodable {
    let level: String
    let label: String
    let summary: String
}

/**
 * What the consent dialog shows: the identity it names and the levels it offers.
 * The SAME shape `desktopConsentContent` (packages/lib/src/env-bridge/desktop-pairing.ts)
 * emits — `identity` is its pre-formatted lines (account, deployment, drive, folder).
 * A key renamed on either side makes every decode fail, so a contract test pins
 * these field names against that function's output.
 */
struct ConnectionDetails: Decodable {
    let identity: [String]
    let title: String
    let question: String
    let levels: [ConsentLevel]
    let defaultLevel: String
    let fullAccessWarning: String
    let footnote: String
}

/** The owner's ONE choice: the access level this computer is connected at. */
struct ConnectionConsent: Encodable {
    let accessLevel: String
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

    /** The level radio buttons: one shared action makes AppKit treat them as ONE group. */
    var levelChoices: [NSButton] = []
    @objc func chooseLevel(_ sender: NSButton) {
        for choice in levelChoices where choice !== sender { choice.state = .off }
        sender.state = .on
    }

    /** A click on a level's summary chooses that level, as a click on its name does. */
    @objc func chooseSummary(_ sender: NSClickGestureRecognizer) {
        guard let summary = sender.view, levelChoices.indices.contains(summary.tag) else { return }
        chooseLevel(levelChoices[summary.tag])
    }
}

/**
 * THE CONSENT DIALOG (LEN-10): one window naming the account, the deployment,
 * the drive and the folder, and offering the three access levels with Ask me
 * selected. Choosing Full access asks for confirmation ONCE, with the warning
 * that names the consequence. The answer is the chosen level, as JSON.
 */
func confirmConnection() -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let details = try? JSONDecoder().decode(ConnectionDetails.self, from: input) else { exit(1) }

    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)

    let visibleScreen = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
    let windowWidth = min(520, (visibleScreen?.width ?? 600) - 40)
    // As tall as the screen allows, so the text scrolls only when it cannot fit.
    let maxWindowHeight = (visibleScreen?.height ?? 720) - 80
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
               color: NSColor = .labelColor, indent: CGFloat = 0, wrapLongValues: Bool = false) -> NSTextField {
        let textWidth = contentWidth - indent
        let text = NSTextField(wrappingLabelWithString: content)
        text.font = font
        text.textColor = color
        text.preferredMaxLayoutWidth = textWidth
        text.lineBreakMode = wrapLongValues ? .byCharWrapping : .byWordWrapping
        if indent > 0 {
            let row = NSStackView(views: [text])
            row.edgeInsets = NSEdgeInsets(top: 0, left: indent, bottom: 0, right: 0)
            review.addArrangedSubview(row)
        } else {
            review.addArrangedSubview(text)
        }
        let measurementBounds = NSRect(x: 0, y: 0, width: textWidth, height: CGFloat.greatestFiniteMagnitude)
        let measuredHeight = text.cell?.cellSize(forBounds: measurementBounds).height ?? text.fittingSize.height
        NSLayoutConstraint.activate([
            text.widthAnchor.constraint(equalToConstant: textWidth),
            text.heightAnchor.constraint(greaterThanOrEqualToConstant: ceil(measuredHeight))
        ])
        return text
    }

    label(details.title, font: .boldSystemFont(ofSize: 19))
    // The identity lines, as the shared library wrote them; selectable so a long account or path can be copied.
    var lastIdentity: NSTextField?
    for line in details.identity {
        let text = label(line, wrapLongValues: true)
        text.isSelectable = true
        lastIdentity = text
    }
    if let lastIdentity { review.setCustomSpacing(16, after: lastIdentity) }

    label(details.question, font: .boldSystemFont(ofSize: NSFont.systemFontSize))

    // The three levels, in rising order, as radio buttons of one group (one shared action); Ask me is selected.
    // A radio button draws its title on ONE line and cuts the rest, so only the level's name is its title and
    // the summary is a wrapping label below it: what each level allows is always readable in full.
    let actions = ConsentActions()
    var choices: [NSButton] = []
    for offered in details.levels {
        let choice = NSButton(radioButtonWithTitle: offered.label, target: actions,
                              action: #selector(ConsentActions.chooseLevel(_:)))
        choice.state = offered.level == details.defaultLevel ? .on : .off
        choice.setAccessibilityHelp(offered.summary)
        review.addArrangedSubview(choice)
        review.setCustomSpacing(2, after: choice)
        let summary = label(offered.summary, color: .secondaryLabelColor, indent: 22)
        summary.tag = choices.count
        summary.addGestureRecognizer(NSClickGestureRecognizer(target: actions, action: #selector(ConsentActions.chooseSummary(_:))))
        choices.append(choice)
    }
    actions.levelChoices = choices
    review.setCustomSpacing(16, after: review.arrangedSubviews.last ?? review)

    label(details.footnote, color: .secondaryLabelColor)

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
    // A scroller that stays visible: text below the fold must never look like the end of the message.
    scroll.scrollerStyle = .legacy
    scroll.hasVerticalScroller = documentHeight > viewportHeight
    scroll.drawsBackground = false
    let document = ConsentDocumentView(frame: NSRect(x: 0, y: 0, width: scroll.contentSize.width, height: documentHeight))
    review.frame = NSRect(x: padding, y: padding, width: contentWidth, height: reviewHeight)
    document.addSubview(review)
    scroll.documentView = document
    contentView.addSubview(scroll)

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
    // The selected radio button, by position: the buttons were built from the levels in order.
    // EXACTLY one must be on; anything else is not a choice the owner made, so nothing connects.
    let selected = choices.indices.filter { choices[$0].state == .on }
    guard selected.count == 1 else { exit(2) }
    let level = details.levels[selected[0]].level
    // Choosing Full access asks to confirm it ONCE, with the warning that names the consequence.
    if level == "full_access" {
        let warning = NSAlert()
        warning.alertStyle = .warning
        warning.messageText = "Give this computer Full access?"
        warning.informativeText = details.fullAccessWarning
        warning.addButton(withTitle: "Give Full access")
        warning.addButton(withTitle: "Cancel")
        warning.window.initialFirstResponder = warning.buttons.last
        guard warning.runModal() == .alertFirstButtonReturn else { exit(2) }
    }
    let decision = ConnectionConsent(accessLevel: level)
    guard let result = try? JSONEncoder().encode(decision) else { exit(1) }
    FileHandle.standardOutput.write(result)
    exit(0)
}

struct FileOperation: Decodable {
    let root: String
    let rootDevice: String
    let rootInode: String
    /** The UUID of the approved folder's volume; absent when it has none, or the pairing predates it. */
    let rootVolume: String?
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

/** `st_dev` is given out at each mount; this stays with the volume. `nil` when the file system has none. */
func volumeUUID(of file: Int32) -> String? {
    var wanted = attrlist()
    wanted.bitmapcount = u_short(ATTR_BIT_MAP_COUNT)
    wanted.volattr = attrgroup_t(ATTR_VOL_INFO) | attrgroup_t(ATTR_VOL_UUID)
    // The answer: its own length, then the 16 bytes of the UUID.
    let expected = MemoryLayout<UInt32>.size + MemoryLayout<uuid_t>.size
    var answer = [UInt8](repeating: 0, count: expected)
    guard fgetattrlist(file, &wanted, &answer, answer.count, 0) == 0,
          answer.withUnsafeBytes({ $0.load(as: UInt32.self) }) == UInt32(expected) else { return nil }
    let bytes = Array(answer[MemoryLayout<UInt32>.size...])
    guard bytes.contains(where: { $0 != 0 }) else { return nil }
    return NSUUID(uuidBytes: bytes).uuidString
}

/** The folder at the path on stdin, never through a link. Exit 2: no folder is there. */
func identifyFolder() -> Never {
    guard #available(macOS 15.4, *) else { exit(1) }
    guard let input = try? readFileRequestData(FileHandle.standardInput, through: 65536),
          let path = String(data: input, encoding: .utf8), path.hasPrefix("/"), !path.utf8.contains(0) else { exit(1) }
    let folder = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    if folder < 0 { exit([ENOENT, ENOTDIR, ELOOP].contains(errno) ? 2 : 1) }
    var info = stat()
    guard fstat(folder, &info) == 0 else { exit(1) }
    var identity = ["device": String(info.st_dev), "inode": String(info.st_ino)]
    if let volume = volumeUUID(of: folder) { identity["volume"] = volume }
    respondToFileRequest(identity)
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
          String(rootInfo.st_ino) == request.rootInode,
          request.rootVolume.map({ $0 == volumeUUID(of: root) }) ?? (String(rootInfo.st_dev) == request.rootDevice) else {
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
if CommandLine.arguments == [CommandLine.arguments[0], "identify"] { identifyFolder() }
if CommandLine.arguments == [CommandLine.arguments[0], "fs-read"] { performFileOperation(writing: false) }
if CommandLine.arguments == [CommandLine.arguments[0], "fs-write"] { performFileOperation(writing: true) }

// The private key travels through pipes only. The app's signed helper owns
// this service in the current user's Keychain.
let arguments = CommandLine.arguments
guard arguments.count == 3, ["read", "read-quiet", "write", "update", "delete"].contains(arguments[1]) else {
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
case "read", "read-quiet":
    // Nobody asked for this read just now: a locked Keychain is a failure, not a prompt.
    if arguments[1] == "read-quiet" { guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { exit(1) } }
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
