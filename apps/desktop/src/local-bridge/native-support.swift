import AppKit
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

func confirmConnection() -> Never {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let details = try? JSONDecoder().decode(ConnectionDetails.self, from: input) else { exit(1) }

    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    application.activate(ignoringOtherApps: true)

    let alert = NSAlert()
    alert.messageText = "Allow connection?"
    alert.informativeText = """
        PageSpace account: \(details.account)
        Deployment: \(details.origin)
        Drive: \(details.drive)
        Folder: \(details.folder)
        """
    let allow = alert.addButton(withTitle: "Allow connection")
    allow.keyEquivalent = ""
    let cancel = alert.addButton(withTitle: "Cancel")
    cancel.keyEquivalent = "\u{1b}"

    let permissions = NSStackView()
    permissions.orientation = .vertical
    permissions.alignment = .leading
    permissions.spacing = 8
    permissions.translatesAutoresizingMaskIntoConstraints = false
    permissions.widthAnchor.constraint(equalToConstant: 350).isActive = true

    func description(_ content: String) {
        let text = NSTextField(wrappingLabelWithString: content)
        text.preferredMaxLayoutWidth = 350
        permissions.addArrangedSubview(text)
    }

    func checkbox(_ title: String) -> NSButton {
        let button = NSButton(checkboxWithTitle: title, target: nil, action: nil)
        button.state = .off
        permissions.addArrangedSubview(button)
        return button
    }

    description("Read files in this folder is enabled.")
    let write = checkbox("Write files")
    description("Sensitive writes require separate passkey approval.")
    let execute = checkbox("Run commands")
    description("Approved commands run with your macOS privileges and can reach beyond this folder.")
    let terminal = checkbox("Open a terminal")
    description("Opening a terminal requires separate passkey approval. The shell can reach beyond this folder.")
    description("File contents and command or terminal results can be sent to PageSpace. Closing the window keeps the connection available. Disconnect or quit from the menu bar to stop it.")
    alert.accessoryView = permissions
    alert.window.initialFirstResponder = cancel

    guard alert.runModal() == .alertFirstButtonReturn else { exit(2) }
    let decision = ConnectionPermissions(write: write.state == .on, execute: execute.state == .on, terminal: terminal.state == .on)
    guard let result = try? JSONEncoder().encode(decision) else { exit(1) }
    FileHandle.standardOutput.write(result)
    exit(0)
}

if CommandLine.arguments == [CommandLine.arguments[0], "confirm"] {
    confirmConnection()
}

// The private key travels through pipes only. The app's signed helper owns
// this service in the current user's Keychain.
let arguments = CommandLine.arguments
guard arguments.count == 3, ["read", "write", "delete"].contains(arguments[1]) else {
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
case "write":
    let secret = FileHandle.standardInput.readDataToEndOfFile()
    guard !secret.isEmpty, secret.count <= 131072 else { exit(1) }
    var entry = query
    entry[kSecValueData as String] = secret
    status = SecItemAdd(entry as CFDictionary, nil)
default:
    status = SecItemDelete(query as CFDictionary)
}

exit(status == errSecSuccess ? 0 : status == errSecItemNotFound ? 2 : 1)
