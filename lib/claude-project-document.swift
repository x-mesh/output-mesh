import AppKit
import ApplicationServices

struct Document: Encodable {
    let projectID: String
    let projectTitle: String
    let id: String
    let title: String
    let text: String
}

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, key as CFString, &value)
    return value
}

func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func collectDocuments(in element: AXUIElement, frameID: String? = nil, project: (id: String, title: String)? = nil, depth: Int = 0, seen: inout Set<String>, documents: inout [Document]) {
    guard depth < 80 else { return }
    var id = frameID
    var currentProject = project
    let role = attribute(element, "AXRole") as? String
    if role == "AXWebArea", let url = attribute(element, "AXURL") as? URL {
        let segments = url.path.split(separator: "/")
        if url.scheme == "https", url.host == "claude.ai", segments.count == 3,
           segments[0] == "epitaxy", segments[1] == "project",
           let title = attribute(element, "AXTitle") as? String, title.hasSuffix(" - Claude Code") {
            currentProject = (String(segments[2]), String(title.dropLast(" - Claude Code".count)))
        }
        let suffix = ".frame.claudeusercontent.com"
        if url.scheme == "https", let host = url.host, host.hasSuffix(suffix),
           let uuid = UUID(uuidString: String(host.dropLast(suffix.count))) {
            let documentID = uuid.uuidString.lowercased()
            id = url.path.hasPrefix("/_f/") || documentID == frameID ? documentID : nil
        } else {
            id = nil
        }
    }
    if role == "AXTextArea", let id, !seen.contains(id), let currentProject,
       let value = attribute(element, "AXValue") as? String {
        let text = value.replacingOccurrences(of: "\u{200b}", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
        if let title = text.split(separator: "\n", maxSplits: 1).first, !title.isEmpty {
            seen.insert(id)
            documents.append(Document(projectID: currentProject.id, projectTitle: currentProject.title, id: id, title: String(title), text: text))
            return
        }
    }
    for child in attribute(element, "AXChildren") as? [AXUIElement] ?? [] {
        collectDocuments(in: child, frameID: id, project: currentProject, depth: depth + 1, seen: &seen, documents: &documents)
    }
}

guard let claude = NSRunningApplication.runningApplications(withBundleIdentifier: "com.anthropic.claudefordesktop").first else {
    fail("Open the project document in Claude Desktop.", code: 3)
}
guard AXIsProcessTrusted() else { fail("Allow Accessibility access for this terminal in macOS System Settings.", code: 2) }
let app = AXUIElementCreateApplication(claude.processIdentifier)
let windows = attribute(app, "AXWindows") as? [AXUIElement] ?? []
var documents: [Document] = []
var seen: Set<String> = []
for window in windows {
    collectDocuments(in: window, seen: &seen, documents: &documents)
}
guard !documents.isEmpty else {
    fail("The Claude Desktop window has no readable project document.", code: 4)
}
FileHandle.standardOutput.write(try JSONEncoder().encode(documents))
